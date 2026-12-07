import { createHash } from "node:crypto";
import { makeLibrary } from "../library.js";
import { isValidGameId, projectEntry, projectGame } from "./memberProfile.js";
import { readIdentity } from "./memberIdentity.js";
import { getJson, listKeys, resolveStore } from "./store.js";

const allowedCoversByStore = new WeakMap();
const ALLOWLIST_TTL_MS = 10_000;
const MAX_CACHED_ACCOUNTS = 64;

function memberBase(account) {
  if (account?.kind !== "member" || !/^[0-9a-f]{32}$/.test(account.id)) {
    throw new Error("Invalid player account");
  }
  return `members/${account.id}/`;
}

function snapshotPrefix(account) {
  return `${memberBase(account)}profiles/`;
}

function coversKey(account) {
  return `${memberBase(account)}covers.json`;
}

function sanitizeCoverMap(raw) {
  const clean = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return clean;
  for (const [key, val] of Object.entries(raw)) {
    const id = typeof key === "string" ? key.trim().toUpperCase() : "";
    const hash = typeof val === "string" ? val.trim().toLowerCase() : "";
    if (isValidGameId(id) && /^[a-f0-9]{64}$/.test(hash)) clean[id] = hash;
  }
  return clean;
}

export async function readMemberCovers(store, account) {
  const root = resolveStore(store);
  const raw = await getJson(root, coversKey(account), null);
  return sanitizeCoverMap(raw?.covers);
}

export async function isMemberCoverAllowed(store, account, hash, nowMs) {
  const root = resolveStore(store);
  const key = coversKey(account);
  let entries = allowedCoversByStore.get(root);
  if (!entries) {
    entries = new Map();
    allowedCoversByStore.set(root, entries);
  }
  // Bound both resident accounts and simultaneous reads during a cold burst.
  while (!entries.has(key) && entries.size >= MAX_CACHED_ACCOUNTS) {
    const [oldestKey, oldest] = entries.entries().next().value;
    await oldest.hashes;
    if (entries.get(oldestKey) === oldest) entries.delete(oldestKey);
  }
  let entry = entries.get(key);
  if (!entry || nowMs >= entry.expiresAt) {
    const loading = { expiresAt: Infinity };
    loading.hashes = root.get(key, { type: "json" }).then(raw => {
      loading.expiresAt = nowMs + ALLOWLIST_TTL_MS;
      return new Set(Object.values(sanitizeCoverMap(raw?.covers)));
    }).catch(() => {
      // Deny on storage errors and let the next request retry immediately.
      if (entries.get(key) === loading) entries.delete(key);
      return new Set();
    });
    entries.set(key, loading);
    entry = loading;
  }
  return (await entry.hashes).has(hash);
}

export async function mergeMemberCovers(store, account, updates) {
  const root = resolveStore(store);
  const cleanUpdates = sanitizeCoverMap(updates);
  const entries = Object.entries(cleanUpdates);
  if (!entries.length) return {};
  const existing = await readMemberCovers(root, account);
  let changed = false;
  for (const [id, hash] of entries) {
    if (existing[id] !== hash) {
      existing[id] = hash;
      changed = true;
    }
  }
  if (changed) {
    const key = coversKey(account);
    await root.set(key, JSON.stringify({ covers: existing }), { cacheControl: "private, no-store" });
    allowedCoversByStore.get(root)?.delete(key);
  }
  return existing;
}

async function revisions(store, prefix) {
  const keys = await listKeys(store, prefix);
  return keys.filter(k => k.startsWith(prefix) && /^\d{13}-[a-f0-9]{64}\.json$/.test(k.slice(prefix.length))).sort().reverse();
}
async function readRevision(store, prefix) {
  // A concurrent writer can retire a key between listing and reading.
  for (let attempt = 0; attempt < 3; attempt++) {
    const [key] = await revisions(store, prefix);
    if (!key) return null;
    const data = await store.get(key, {type: "json"});
    if (data) return data;
  }
  throw new Error("Profile changed during read");
}

export async function latestProfile(store, account) {
  const prefix = snapshotPrefix(account);
  const [full, playtime] = await Promise.all([readRevision(store, prefix), readRevision(store, prefix + "partial/")]);
  if (!playtime || (full && Date.parse(playtime.capturedAt) <= Date.parse(full.capturedAt))) return full;
  if (!full) return {
    schema: "ps5stats.profile/1", capturedAt: playtime.capturedAt,
    profileName: account.username || "PS5 Player", games: playtime.games
  };
  const byId = new Map(full.games.map(game => [game.titleId, game]));
  for (const game of playtime.games) {
    const previous = byId.get(game.titleId);
    byId.set(game.titleId, previous ? {...previous, playtimeSec: game.playtimeSec,
      lastPlayed: game.lastPlayed ?? previous.lastPlayed} : game);
  }
  return {...full, capturedAt: playtime.capturedAt,
    games: [...byId.values()].sort((a, b) => a.titleId.localeCompare(b.titleId))};
}

async function saveRevision(store, prefix, profile, nowMs) {
  const time = Date.parse(profile.capturedAt);
  if (!Number.isFinite(time) || time < Date.UTC(2000, 0, 1) || time > nowMs + 300000) {
    return {status: 400, error: "invalid_capture_time"};
  }
  const json = JSON.stringify(profile);
  const key = `${prefix}${String(time).padStart(13, "0")}-${createHash("sha256").update(json).digest("hex")}.json`;
  const [current] = await revisions(store, prefix);
  if (current > key) return {status: 409, error: "older_profile"};
  if (key !== current) await store.set(key, json, {cacheControl: "private, no-store"});
  // Immutable keys give concurrent or retried uploads the same deterministic winner.
  const [latest, ...obsolete] = await revisions(store, prefix);
  await Promise.all(obsolete.map(old => store.delete(old)));
  if (latest !== key) return {status: 409, error: "older_profile"};
  return {status: 200, capturedAt: profile.capturedAt, games: profile.games.length};
}

export function saveProfile(store, account, profile, nowMs) {
  return saveRevision(store, snapshotPrefix(account), profile, nowMs);
}

export function savePartial(store, account, profile, nowMs) {
  return saveRevision(store, snapshotPrefix(account) + "partial/", profile, nowMs);
}

export function compactOverview(full) {
  if (full.games.length <= 6) return full;
  const {games} = makeLibrary(full.games);
  const recent = games.filter(game => game.lastPlayed || game.playtimeSec > 0).slice(0, 5);
  const most = games.reduce((best, game) => game.playtimeSec > (best?.playtimeSec || 0) ? game : best, null);
  return {...full, games: most && !recent.includes(most) ? [...recent, most] : recent, complete: false};
}

export function accountStore(store, account) {
  const root = resolveStore(store);
  snapshotPrefix(account);
  let snapshot, coversPromise, entries;
  return {
    async get(key) {
      if (key === "view/icons.json") {
        coversPromise ??= readMemberCovers(root, account);
        return {hashes: [...new Set(Object.values(await coversPromise))]};
      }
      if (key === "view/saves.json") return {saves: []};
      const title = /^view\/game\/([A-Za-z0-9_-]{4,32})\.json$/.exec(key);
      const overview = key === "view/overview.json" || key === "view/home.json";
      if (!title && !overview && key !== "view/games.json" && key !== "view/summary.json") return null;
      snapshot ??= latestProfile(root, account);
      coversPromise ??= readMemberCovers(root, account);
      const [profile, covers, identity] = await Promise.all([snapshot, coversPromise,
        overview || key === "view/summary.json" ? readIdentity(root, account.loginId) : null]);
      if (title) {
        const game = profile?.games.find(g => g.titleId === title[1]);
        return game ? projectGame(game, covers) : null;
      }
      entries ??= (profile?.games || []).map(g => projectEntry(g, covers));
      const base = {schema: "ps5stats.view/1", generatedAt: profile?.capturedAt || null};
      if (key === "view/games.json") return {...base, games: entries};
      const lib = makeLibrary(entries);
      const summary = {
        ...base, lastSyncAt: base.generatedAt, lastMetaSyncAt: base.generatedAt,
        users: [{name: identity.displayName || profile?.profileName || account.username}],
        totals: {games: lib.games.length, playtimeSec: lib.playtimeSec, trophies: lib.totals},
      };
      if (!overview) return summary;
      const revision = createHash("sha256").update(JSON.stringify([base.generatedAt, identity, entries, summary.users])).digest("hex");
      const full = {accountId: account.id, identity, summary, games: entries, complete: true, revision};
      return key === "view/home.json" ? compactOverview(full) : full;
    }
  };
}
