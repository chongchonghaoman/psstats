import { getJson, setJson } from "../store.js";
import { bundledCatalogs } from "./bundled.js";
import { dailyCatalogKey } from "./daily.js";
import { referenceSetKey } from "./directory.js";
import { fetchCatalog } from "./psray.js";

const pending = new Map();
export const referenceLocales = Object.freeze({
  en:"en-US", es:"es-ES", "pt-BR":"pt-BR", "zh-CN":"zh-Hans", ru:"ru-RU", ar:"ar-AE",
  tr:"tr-TR", id:"id-ID", fr:"fr-FR", de:"de-DE", it:"it-IT", fa:"fa-IR"
});
const complete = (entry, npwr) => entry?.catalog?.npwr === npwr && entry.catalog.name &&
  Array.isArray(entry.catalog.groups) && Array.isArray(entry.catalog.platforms) && entry.catalog.rows;

function referenceView(catalog) {
  const {npwr, psrayId, name, platforms, language, iconUrl, groups} = catalog;
  const rows = Object.entries(catalog.rows).map(([id,row]) => ({id:Number(id), ...row}));
  const ordered = [...groups].sort((a,b) => Number(b.id === "default") - Number(a.id === "default") || a.id.localeCompare(b.id));
  return {npwr, name, platforms, language, languageSource:catalog.languageSource || "unknown", iconUrl, groups:ordered, rows, total:rows.length,
    sourceUrl:`https://psray.net/trophies/${psrayId}?lang=${encodeURIComponent(language)}`};
}

export async function readReferenceCatalog(npwr, store, {now = Date.now(), retrieve = fetchCatalog, locale = null, cachedOnly = false} = {}) {
  const requested = locale ? referenceLocales[locale] : "zh-Hans";
  const key = locale ? `catalog/reference-v1/sets/${npwr}/${locale}.json` : referenceSetKey(npwr);
  const [saved, daily] = await Promise.all([getJson(store, key), getJson(store, dailyCatalogKey(npwr))]);
  const matchingDaily = !locale || daily?.catalog?.language === requested ? daily : null;
  const latest = [saved, matchingDaily].filter(item => complete(item, npwr)).sort((a,b) => b.checkedAt - a.checkedAt)[0];
  if (cachedOnly) return latest || null;
  if (latest && now < latest.checkedAt + 86400000) return latest;
  if (pending.has(key)) return pending.get(key);
  async function load() {
    const known = latest?.catalog || daily?.catalog || bundledCatalogs[npwr];
    try {
      // A shared/regional pack is identified by its exact NPWR across the full PlayStation catalogue.
      const catalog = await retrieve(npwr, {knownId:known?.psrayId, platform:"", lang:requested, signal:AbortSignal.timeout(11000)});
      if (!catalog && !latest) return null;
      if (!complete({catalog}, npwr)) throw new Error("Incomplete trophy reference");
      const expected = latest?.catalog || daily?.catalog || bundledCatalogs[npwr];
      if (Object.keys(expected?.rows || {}).some(id => !Object.hasOwn(catalog.rows, id))) throw new Error("Incomplete trophy reference");
      const entry = {catalog, checkedAt:now};
      await setJson(store, key, entry).catch(() => {});
      return entry;
    } catch (error) {
      if (latest) return {...latest, stale:true};
      throw error;
    }
  }
  const promise = load();
  pending.set(key,promise);
  try { return await promise; } finally { pending.delete(key); }
}

export async function referenceByPack(npwr, store, options) {
  const entry = await readReferenceCatalog(npwr, store, options);
  if (!entry) return null;
  return {...referenceView(entry.catalog), ...(entry.stale ? {stale:true} : {})};
}
