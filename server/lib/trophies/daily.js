import { makeLibrary } from "../../library.js";
import { getJson } from "../store.js";
import { bundledCatalogs } from "./bundled.js";
import { fetchCatalog, validPack } from "./psray.js";
import { refreshDirectory } from "./directory.js";

export const dailyCatalogKey = npwr => `catalog/psn-daily/${npwr}.json`;
export const dailyStatusKey = "catalog/psn-daily/last-run.json";
const localDay = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);

async function refreshPack(npwr, platform, store, checkedAt, retrieve) {
  const key = dailyCatalogKey(npwr);
  const saved = await store.get(key, {type: "json"});
  const previous = saved?.catalog;
  if (previous?.npwr === npwr && saved.day === localDay(checkedAt)) {
    return {npwr, state: "current", trophies: Object.keys(previous.rows).length};
  }
  const known = previous || bundledCatalogs[npwr] || (await getJson(store, `catalog/psn-v1/${npwr}.json`))?.catalog;
  const incoming = await retrieve(npwr, {platform, knownId: known?.psrayId, signal: AbortSignal.timeout(11000)});
  if (!incoming) return {npwr, state: "unlisted"};
  if (incoming.npwr !== npwr || !Object.keys(incoming.rows).length ||
      Object.keys(known?.rows || {}).some(id => !Object.hasOwn(incoming.rows, id))) {
    return {npwr, state: "incomplete"};
  }
  await store.set(key, JSON.stringify({day: localDay(checkedAt), checkedAt, catalog: incoming}));
  return {npwr, state: "refreshed", trophies: Object.keys(incoming.rows).length};
}

export async function refreshDailyCatalog(store, {clock = Date.now, retrieve = fetchCatalog, readPage} = {}) {
  const started = clock();
  const [snapshot, lastRun, referenceDirectory] = await Promise.all([
    getJson(store, "view/games.json"), getJson(store, dailyStatusKey), refreshDirectory(store, started, readPage)
  ]);
  if (!Array.isArray(snapshot?.games)) {
    const report = {status: "failed", reason: "game_library_unavailable", referenceDirectory,
      startedAt: new Date(started).toISOString(), finishedAt: new Date(clock()).toISOString()};
    await store.set(dailyStatusKey, JSON.stringify(report));
    return report;
  }
  const packs = new Map();
  for (const game of makeLibrary(snapshot.games).byId.values()) {
    const platform = String(game.platform).toUpperCase();
    if (["PS5", "PS4"].includes(platform) && validPack(game.npwr) && !packs.has(game.npwr)) packs.set(game.npwr, platform);
  }
  const deferred = new Set(lastRun?.results?.filter(item => item.state === "deferred").map(item => item.npwr));
  const queue = [...packs.keys()].sort((a, b) => Number(deferred.has(b)) - Number(deferred.has(a)) || a.localeCompare(b));
  const results = [];
  let next = 0;
  async function worker() {
    while (next < queue.length) {
      const npwr = queue[next++];
      if (clock() - started > 95000) {
        results.push({npwr, state: "deferred"});
        continue;
      }
      try {
        results.push(await refreshPack(npwr, packs.get(npwr), store, started, retrieve));
      } catch (error) {
        const result = {npwr, state: "failed"};
        if (Number.isInteger(error?.status)) result.upstreamStatus = error.status;
        results.push(result);
      }
    }
  }
  await Promise.all(Array.from({length: Math.min(3, queue.length)}, worker));
  const refreshed = results.filter(item => item.state === "refreshed").length;
  const alreadyCurrent = results.filter(item => item.state === "current").length;
  const report = {
    status: refreshed + alreadyCurrent === queue.length && referenceDirectory.state !== "unavailable" ? "ok" : "partial",
    startedAt: new Date(started).toISOString(), finishedAt: new Date(clock()).toISOString(),
    sets: queue.length, refreshed, alreadyCurrent, referenceDirectory,
    trophies: results.reduce((n, item) => n + (item.trophies || 0), 0),
    results: results.sort((a,b) => a.npwr.localeCompare(b.npwr))
  };
  await store.set(dailyStatusKey, JSON.stringify(report));
  return report;
}
