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
  return {...game, trophies: {
    ...trophies, list: rows,
    catalog: catalog ? {provider: "PSRay", setId: catalog.psrayId, language: catalog.language, matched} : null
  }};
}
