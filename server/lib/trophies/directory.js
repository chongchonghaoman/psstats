import { getJson, setJson } from "../store.js";
import { fetchReferencePage } from "./psray.js";

const indexKey = "catalog/reference-v1/newest.json";
export const referenceSetKey = npwr => `catalog/reference-v1/sets/${npwr}.json`;
const day = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);
const defaultPage = {query:"", platform:"", page:1};
const warmPages = new Map();

export async function refreshDirectory(store, now, readPage = fetchReferencePage) {
  const previous = await getJson(store, indexKey);
  if (previous?.day === day(now) && previous.page?.total > 0) {
    return {state:"current", sets:previous.page.total, checkedAt:previous.checkedAt};
  }
  try {
    const page = await readPage(defaultPage, {signal:AbortSignal.timeout(10000)});
    if (!page.total || !page.games.length) throw new Error("Empty global directory");
    await setJson(store, indexKey, {day:day(now), checkedAt:now, page});
    return {state:"refreshed", sets:page.total, checkedAt:now};
  } catch {
    return {state:"unavailable", sets:previous?.page?.total ?? null, checkedAt:previous?.checkedAt ?? null};
  }
}

export async function browseDirectory(store, params, {now = Date.now(), readPage = fetchReferencePage} = {}) {
  const firstPage = !params.query && !params.platform && params.page === 1 && (!params.lang || params.lang === "zh-Hans");
  const published = firstPage ? await getJson(store, indexKey) : null;
  if (published?.day === day(now) && published.page?.total) return published.page;
  const key = JSON.stringify([params.query, params.platform, params.page, params.lang || "zh-Hans"]);
  const cached = warmPages.get(key);
  if (cached && now < cached.checkedAt + 10 * 60000) return cached.page;
  try {
    const page = await readPage(params, {signal:AbortSignal.timeout(10000)});
    if (warmPages.size >= 96 && !warmPages.has(key)) warmPages.delete(warmPages.keys().next().value);
    warmPages.set(key, {page, checkedAt:now});
    return page;
  } catch (error) {
    const fallback = cached?.page || published?.page;
    if (fallback) return {...fallback, stale:true};
    throw error;
  }
}
