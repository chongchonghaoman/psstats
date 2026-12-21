import { getJson, setJson } from "../store.js";
import { bundledCatalogs, bundledOn } from "./bundled.js";
import { dailyCatalogKey } from "./daily.js";
import { referenceSetKey } from "./directory.js";
import { fetchCatalog, referencePlatforms, validPack } from "./psray.js";
import { readReferenceCatalog, referenceLocales } from "./reference.js";

const hour = 3600000;
const lifetime = 30 * 24 * hour;
const bundledUntil = Date.parse(bundledOn) + lifetime;
const pending = new Map();

function covers(catalog, list) {
  return catalog && list.every(row => Object.hasOwn(catalog.rows, row.id));
}

async function catalogFor(npwr, platform, list, store, now, fetchImpl, cachedOnly) {
  const snapshots = await Promise.all([getJson(store,dailyCatalogKey(npwr)), getJson(store,referenceSetKey(npwr))]);
  const published = snapshots.filter(item => item?.catalog?.npwr === npwr).sort((a,b) => b.checkedAt - a.checkedAt)[0];
  const seed = published?.catalog || bundledCatalogs[npwr];
  const upToDateUntil = published ? published.checkedAt + lifetime : bundledUntil;
  if (now < upToDateUntil && covers(seed, list)) return seed;

  const key = `catalog/psn-v1/${npwr}.json`;
  const cached = await getJson(store, key);
  const previous = cached?.catalog?.npwr === npwr && (!published || cached.checkedAt > published.checkedAt)
    ? cached.catalog : seed;
  if (cachedOnly) return previous;
  if (cached?.retryAfter > now ||
      (cached?.checkedAt + lifetime > now && covers(previous, list))) return previous;

  if (pending.has(npwr)) return pending.get(npwr);
  async function update() {
    let catalog = previous;
    let retryAfter;
    let checkedAt = cached?.checkedAt || 0;
    try {
      const incoming = await fetchCatalog(npwr, {platform, knownId:previous?.psrayId, fetchImpl, signal: AbortSignal.timeout(7500)});
      if (incoming) {
        catalog = incoming;
        checkedAt = now;
      }
      retryAfter = now + 6 * hour;
    } catch {
      retryAfter = now + hour / 12;
    }
    // A transient provider or cache failure must not prevent access to a player's progress.
    await setJson(store, key, {catalog: catalog || null, checkedAt, retryAfter}).catch(() => {});
    return catalog;
  }
  const request = update();
  pending.set(npwr, request);
  try {
    return await request;
  } finally {
    pending.delete(npwr);
  }
}

function savedName(name) {
  return typeof name === "string" && name.trim() && !/^奖杯\s*#\s*\d+$/u.test(name.trim()) ? name : null;
}

const gradeNames = ["platinum", "gold", "silver", "bronze"];

function recomputeCounts(trophies, rows) {
  const earnedRows = rows.filter(r => r.earned);
  const resolved = Object.fromEntries(gradeNames.map(g => [g, earnedRows.filter(r => r.grade === g).length]));
  const resolvedKnown = gradeNames.reduce((sum, g) => sum + resolved[g], 0);
  const stored = trophies.counts || {};
  const storedKnown = gradeNames.reduce((sum, g) => sum + (Number(stored[g]) || 0), 0);
  return resolvedKnown > storedKnown ? resolved : (trophies.counts ? {...stored} : resolved);
}

export async function attachTrophyMetadata(game, store, {now = Date.now(), fetchImpl = fetch, cachedOnly = false, locale = null} = {}) {
  const trophies = game.trophies;
  const list = trophies?.list;
  if (!Array.isArray(list) || !list.length || trophies.supported === false) return game;
  const platform = String(game.platform).toUpperCase();
  const eligible = validPack(game.npwr) && referencePlatforms.includes(platform);
  let localized = null;
  if (eligible && Object.hasOwn(referenceLocales, locale)) {
    const entry = await readReferenceCatalog(game.npwr, store, {locale, now, cachedOnly,
      retrieve: (id, options) => fetchCatalog(id, {...options, fetchImpl})}).catch(() => null);
    if (entry?.catalog?.platforms?.includes(platform)) localized = entry.catalog;
  }
  const catalog = localized || (eligible ? await catalogFor(game.npwr, platform, list, store, now, fetchImpl, cachedOnly || Boolean(locale)) : null);
  let matched = 0;
  const rows = list.map(trophy => {
    const name = savedName(trophy.name);
    const meta = catalog?.rows[trophy.id];
    const groupId = meta?.groupId === "default" ? "000" : meta?.groupId;
    const consoleGroup = trophy.groupId === "default" ? "000" : trophy.groupId;
    if (!meta || (localized && consoleGroup && consoleGroup !== groupId) ||
        (trophy.grade && trophy.grade !== "unknown" && trophy.grade !== meta.grade)) return {...trophy, name};
    matched++;
    return {
      ...trophy,
      grade: trophy.grade && trophy.grade !== "unknown" ? trophy.grade : meta.grade,
      name: localized ? meta.name : name || meta.name,
      detail: localized ? meta.detail : trophy.detail || meta.detail,
      iconUrl: meta.iconUrl,
      groupId,
      hidden: Boolean(trophy.hidden || meta.hidden)
    };
  });
  let expanded = false;
  if (catalog?.rows && !rows.some(r => r.earned === false) &&
      (trophies.total || 0) <= rows.length && Object.keys(catalog.rows).length > rows.length) {
    const seenIds = new Set(rows.map(r => r.id));
    const missing = [];
    for (const [idStr, meta] of Object.entries(catalog.rows)) {
      const id = Number(idStr);
      if (!Number.isSafeInteger(id) || seenIds.has(id)) continue;
      missing.push({
        id, grade: meta.grade, earned: false, name: meta.name, detail: meta.detail,
        iconUrl: meta.iconUrl, groupId: meta.groupId === "default" ? "000" : meta.groupId,
        hidden: Boolean(meta.hidden)
      });
    }
    if (missing.length) {
      missing.sort((a, b) => a.id - b.id);
      rows.push(...missing);
      expanded = true;
    }
  }
  const counts = recomputeCounts(trophies, rows);
  const total = Math.max(Number(trophies.total) || 0, rows.length);
  const earned = Math.max(Number(trophies.earned) || 0, rows.filter(r => r.earned).length);
  const hasCountsDelta = gradeNames.some(g => counts[g] > (Number(trophies.counts?.[g]) || 0));
  const summaryPatch = (trophies.counts != null || trophies.platinum != null || hasCountsDelta || expanded)
    ? {counts, ...counts, total, earned,
        hasPlatinum: rows.some(r => r.grade === "platinum") || (counts.platinum || 0) > 0,
        progress: total ? Math.round(earned * 100 / total) : (trophies.progress ?? 0)}
    : {};
  const nextName = (game.trophyOnly && /^NPWR\d{5}_\d{2}$/.test(String(game.name || "")) && catalog?.name)
    ? catalog.name : game.name;
  return {...game, ...(nextName !== undefined ? {name: nextName} : {}), trophies: {
    ...trophies, ...summaryPatch, list: rows,
    catalog: catalog ? {provider: "PSRay", setId: catalog.psrayId, language: catalog.language, matched} : null
  }};
}
