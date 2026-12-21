import { makeLibrary } from "../library.js";

export const MAX_PROFILE_BYTES = 2 * 1024 * 1024;
export const MAX_PARTIAL_BYTES = 256 * 1024;
export const MAX_PARTIAL_GAMES = 500;
const grades = ["platinum", "gold", "silver", "bronze"];
const titleId = /^(?:PPSA|CUSA|PPCS|PCAS|PLAS|PCJS|PLJS)\d{5}(?:_\d{2})?$/;
const packId = /^NPWR\d{5}_\d{2}$/;
export function isValidGameId(value) {
  return typeof value === "string" && (titleId.test(value) || packId.test(value));
}
function check(condition) { if (!condition) throw new TypeError("invalid_profile"); }
function text(value, max) {
  check(typeof value === "string" && value.length <= max);
  return value.trim();
}
function integer(value, max) {
  check(Number.isSafeInteger(value) && value >= 0 && value <= max);
  return value;
}
function day(value) {
  check(typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value));
  const d = new Date(value + "T00:00:00Z");
  check(Number.isFinite(+d) && d.toISOString().slice(0, 10) === value);
  return value;
}
function instant(value) {
  if (value == null) return null;
  check(typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value));
  day(value.slice(0, 10));
  const d = new Date(value);
  check(Number.isFinite(+d));
  return d.toISOString();
}
function rows(value, limit) {
  check(Array.isArray(value) && value.length <= limit);
  return value;
}
function cleanAward(t) {
  check(t && [...grades, "unknown"].includes(t.grade) && typeof t.earned === "boolean");
  const out = {id: integer(t.id, 65535), grade: t.grade, earned: t.earned};
  if (t.name) out.name = text(t.name, 512);
  if (t.detail) out.detail = text(t.detail, 4096);
  if (t.earned && t.earnedAt) out.earnedAt = instant(t.earnedAt);
  if (t.hidden === true) out.hidden = true;
  return out;
}
function cleanTrophies(t) {
  check(t && typeof t.supported === "boolean");
  if (!t.supported) return {supported: false, total: 0, earned: 0, list: []};
  const list = rows(t.list, 600).map(cleanAward);
  check(new Set(list.map(r => r.id)).size === list.length);
  const total = integer(t.total ?? list.length, 600);
  check(total >= list.length);
  const confirmed = list.filter(r => r.earned);
  const earned = integer(t.earned ?? confirmed.length, total);
  check(earned >= confirmed.length && earned <= total - (list.length - confirmed.length));
  const counts = {};
  for (const grade of grades) {
    const known = confirmed.filter(r => r.grade === grade).length;
    counts[grade] = integer(t.counts?.[grade] ?? known, earned);
    check(counts[grade] >= known);
  }
  check(Object.values(counts).reduce((a,b) => a+b, 0) <= earned);
  return {supported: true, earned, total, counts, list};
}
export function exportGame(game) {
  const id = text(game.titleId, 32).toUpperCase();
  check(titleId.test(id) || packId.test(id));
  check(["ps4","ps5"].includes(game.platform));
  const name = text(game.name, 512);
  check(name);
  const out = {titleId: id, name, platform: game.platform, playtimeSec: integer(game.playtimeSec ?? 0, 1e9), lastPlayed: instant(game.lastPlayed)};
  if (game.npwr != null || packId.test(id)) {
    out.npwr = text(game.npwr || id, 16).toUpperCase();
    check(packId.test(out.npwr));
  }
  if (game.trophyOnly === true || packId.test(id)) out.trophyOnly = true;
  if (game.trophies != null) out.trophies = cleanTrophies(game.trophies);
  if (game.dailyPlaytime != null) {
    const daily = rows(game.dailyPlaytime, 730).map(r => ({date: day(r.date), seconds: integer(r.seconds, 86400)}));
    check(new Set(daily.map(d => d.date)).size === daily.length);
    out.dailyPlaytime = daily.sort((a,b) => a.date.localeCompare(b.date));
  }
  if (game.sessions != null) {
    out.sessions = rows(game.sessions, 1000).map(r => {
      const start = instant(r.start), end = instant(r.end);
      check(start && end && end >= start);
      return {start, end, durationSec: integer(r.durationSec, 86400)};
    }).sort((a,b) => b.end.localeCompare(a.end));
  }
  return out;
}
export function normalizePartial(input) {
  check(input && input.schema === "ps5stats.playtime/1");
  const capturedAt = instant(input.capturedAt);
  check(capturedAt);
  check(Object.keys(input).every(k => ["schema", "capturedAt", "games"].includes(k)));
  check(Array.isArray(input.games) && input.games.length <= MAX_PARTIAL_GAMES);
  const source = input.games.map(g => {
    check(g && typeof g === "object");
    check(Object.keys(g).every(k => ["titleId", "name", "platform", "playtimeSec", "lastPlayed"].includes(k)));
    const id = text(g.titleId, 32).toUpperCase();
    check(titleId.test(id));
    const name = text(g.name, 512); check(name);
    check(["ps4", "ps5"].includes(g.platform));
    const out = {titleId: id, name, platform: g.platform, playtimeSec: integer(g.playtimeSec, 1e9)};
    if (g.lastPlayed !== undefined) out.lastPlayed = instant(g.lastPlayed);
    return out;
  });
  check(new Set(source.map(g => g.titleId)).size === source.length);
  const library = makeLibrary(source);
  check(library.games.length > 0);
  const games = library.games.map(g => ({titleId: g.titleId, name: g.name, platform: g.platform, playtimeSec: g.playtimeSec, lastPlayed: g.lastPlayed ?? null}));
  const result = {schema: "ps5stats.playtime/1", capturedAt, games};
  check(Buffer.byteLength(JSON.stringify(result)) <= MAX_PARTIAL_BYTES);
  return result;
}

export function normalizeProfile(input) {
  check(input?.schema === "ps5stats.profile/1");
  const capturedAt = instant(input.capturedAt);
  check(capturedAt);
  const profileName = text(input.profileName || "PS5 玩家", 120);
  const source = rows(input.games, 500);
  const ids = source.map(g => text(g.titleId, 32).toUpperCase());
  check(new Set(ids).size === ids.length);
  const library = makeLibrary(source);
  const games = Array.from(library.byId.values(), exportGame);
  const result = {schema: "ps5stats.profile/1", capturedAt, profileName, games};
  check(Buffer.byteLength(JSON.stringify(result)) <= MAX_PROFILE_BYTES);
  return result;
}
function trophySummary(t) {
  const stored = t.counts || {platinum: 0, gold: 0, silver: 0, bronze: 0};
  const sumStored = grades.reduce((s, g) => s + (stored[g] || 0), 0);
  const earnedRows = Array.isArray(t.list) ? t.list.filter(r => r.earned) : [];
  const resolved = Object.fromEntries(grades.map(g => [g, earnedRows.filter(r => r.grade === g).length]));
  const sumResolved = grades.reduce((s, g) => s + resolved[g], 0);
  const counts = sumResolved > sumStored ? resolved : stored;
  return {supported: t.supported, earned: t.earned, total: t.total, ...counts,
    hasPlatinum: (Array.isArray(t.list) && t.list.some(r => r.grade === "platinum")) || counts.platinum > 0,
    progress: t.total ? Math.round(t.earned * 100 / t.total) : 0};
}
export function resolveCoverHash(g, covers) {
  if (!covers || typeof covers !== "object") return null;
  const raw = covers[g.titleId] || (g.npwr ? covers[g.npwr] : null);
  return typeof raw === "string" && /^[a-f0-9]{64}$/i.test(raw) ? raw.toLowerCase() : null;
}
export function projectEntry(g, covers = null) {
  const row = {titleId: g.titleId, name: g.name, platform: g.platform, icon: resolveCoverHash(g, covers),
    playtimeSec: g.playtimeSec, lastPlayed: g.lastPlayed, npwr: g.npwr || null, trophyOnly: Boolean(g.trophyOnly)};
  if (g.trophies) row.trophies = trophySummary(g.trophies);
  return row;
}
export function projectGame(g, covers = null) {
  const entry = projectEntry(g, covers);
  return {schema: "ps5stats.view/1", ...entry, sessions: g.sessions || [], dailyPlaytime: g.dailyPlaytime || [],
    trophies: g.trophies ? {...entry.trophies, counts: g.trophies.counts, list: g.trophies.list} : {supported: false, list: []}};
}
