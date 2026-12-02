// Public catalogue API: https://psray.net/docs/api?lang=en
const endpoint = "https://api.psray.net/trophies";
export const validPack = value => typeof value === "string" && /^NPWR\d{5}_\d{2}$/.test(value);
export const referencePlatforms = ["PS5", "PS4", "PS3", "PSVITA", "PSPC"];
export const referencePageSize = 24;
const grades = new Set(["platinum", "gold", "silver", "bronze"]);
const text = value => typeof value === "string" ? value.trim() : "";

function officialLanguages(data) {
  return new Set((data.available_languages || [])
    .filter(language => language.source === "official")
    .map(language => language.language_code));
}

function publisherLanguage(languages, requested, original) {
  const family = tag => tag?.split("-")[0];
  const sameLanguage = [...languages].find(tag => family(tag) === family(requested));
  return [requested, requested === "zh-Hans" ? "zh-Hant" : null, sameLanguage, "en-US",
    [...languages].find(tag => family(tag) === "en"), original].find(tag => languages.has(tag));
}

function sonyArt(value, npwr) {
  if (typeof value !== "string") return null;
  const legacy = `https://image.api.playstation.com/trophy/np/${npwr}_`;
  if (value.startsWith(legacy) && /^[a-f0-9]+\/[a-f0-9]+\.png$/i.test(value.slice(legacy.length))) return value;
  const prefix = `https://psnobj.prod.dl.playstation.net/psnobj/${npwr}/`;
  return value.startsWith(prefix) &&
    /^[a-z0-9-]+\.(png|jpe?g|webp)$/i.test(value.slice(prefix.length)) ? value : null;
}

function platformsOf(set) {
  return Array.isArray(set?.platform) ? set.platform.filter(p => referencePlatforms.includes(p)) : [];
}

async function publicResponse(url, fetchImpl, signal) {
  const response = await fetchImpl(url, {
    signal, redirect: "error", credentials: "omit", headers: {Accept: "application/json"}
  });
  if (!response.ok) throw Object.assign(new Error(`Trophy catalogue HTTP ${response.status}`), {status: response.status});
  return response.json();
}

export async function fetchReferencePage({query = "", platform = "", page = 1, lang = "zh-Hans"} = {}, {fetchImpl = fetch, signal} = {}) {
  const params = new URLSearchParams({lang, page:String(page), per_page:String(referencePageSize), sort:"newest"});
  if (query) params.set("q", query);
  if (platform) params.set("platform[]", platform);
  const {data, meta} = await publicResponse(`${endpoint}?${params}`, fetchImpl, signal);
  if (!Array.isArray(data) || !Number.isSafeInteger(meta?.total) || meta.total < 0 ||
      !Number.isSafeInteger(meta.total_pages) || meta.total_pages < 0) throw new Error("Invalid directory page");
  const games = data.filter(set => validPack(set.np_communication_id)).map(set => {
    const official = officialLanguages(set);
    const language = publisherLanguage(official, lang, set.default_language);
    const publisher = set.available_languages?.find(item => item.language_code === language && item.source === "official");
    const name = (set.display_language === language && text(set.localized_name)) || text(publisher?.name) || text(set.name);
    const total = [...grades].reduce((sum, grade) => sum + (Number(set.defined_trophies?.[grade]) || 0), 0);
    return {npwr: set.np_communication_id, name, platforms: platformsOf(set), total, iconUrl: sonyArt(set.icon_url, set.np_communication_id)};
  });
  return {games, page, perPage:referencePageSize, total:meta.total, totalPages:meta.total_pages};
}

export function normalizeCatalog(data, npwr, platform = "PS5") {
  const set = data?.trophy_set;
  const platforms = platformsOf(set);
  if (!validPack(npwr) || !platforms.length || (platform && !platforms.includes(platform)) || set?.np_communication_id !== npwr ||
      !Number.isSafeInteger(set.id) || !Array.isArray(data.groups)) {
    throw new Error("Trophy catalogue identity mismatch");
  }
  const official = officialLanguages(data);
  const localized = official.has(data.display_language);
  const original = official.has(set.default_language);
  if (!localized && !original) throw new Error("No publisher language in trophy catalogue");

  const rows = {};
  const groups = [];
  for (const group of data.groups) {
    groups.push({id: group.psn_group_id, name: (localized && text(group.localized_name)) || text(group.name) || group.psn_group_id});
    for (const row of group.trophies) {
      // PSRay also returns internal database IDs. Only the PSN IDs match console records.
      const id = row.psn_trophy_id;
      if (row.np_communication_id !== npwr || row.psn_group_id !== group.psn_group_id ||
          !Number.isSafeInteger(id) || id < 0 || Object.hasOwn(rows, id) ||
          !grades.has(row.type) || typeof row.is_hidden !== "boolean") {
        throw new Error("Invalid or ambiguous PSN trophy identity");
      }
      const localName = localized && text(row.localized_name);
      const name = localName || (original && text(row.name));
      if (!name) continue;
      rows[id] = {
        name,
        detail: localName ? text(row.localized_detail) : text(row.detail),
        grade: row.type, groupId: group.psn_group_id, hidden: row.is_hidden,
        iconUrl: sonyArt(row.icon_url, npwr)
      };
    }
  }
  if (!Object.keys(rows).length) throw new Error("Empty trophy catalogue");
  const language = localized ? data.display_language : set.default_language;
  const label = data.available_languages.find(item => item.source === "official" && item.language_code === language);
  return {npwr, psrayId: set.id, name: text(label?.name) || text(set.name), platforms, language,
    languageSource: label?.source || "unknown",
    iconUrl: sonyArt(set.icon_url, npwr), groups, rows};
}

export async function fetchCatalog(npwr, { fetchImpl = fetch, signal, knownId, platform = "PS5", lang = "zh-Hans" } = {}) {
  if (!validPack(npwr) || (platform && !referencePlatforms.includes(platform))) throw new Error("Invalid PSN trophy set");
  async function read(url) {
    return (await publicResponse(url, fetchImpl, signal)).data;
  }
  async function detail(id) {
    const base = `${endpoint}/${id}?lang=`;
    let data = await read(base + lang);
    if (data?.trophy_set?.id !== id || data.trophy_set.np_communication_id !== npwr) return null;
    const wanted = publisherLanguage(officialLanguages(data), lang, data.trophy_set.default_language);
    if (wanted && data.display_language !== wanted) {
      if (wanted === data.trophy_set.default_language) {
        // The non-localized fields already contain the publisher's original text.
        data = {...data, display_language:null};
      } else {
        data = await read(base + encodeURIComponent(wanted));
      }
    }
    if (data.trophy_set?.id !== id) throw new Error("Unexpected PSRay catalogue ID");
    return normalizeCatalog(data, npwr, platform);
  }
  if (Number.isSafeInteger(knownId) && knownId > 0) {
    try {
      const known = await detail(knownId);
      if (known) return known;
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  const query = new URLSearchParams({q: npwr, per_page: "24", lang});
  if (platform) query.set("platform[]", platform);
  const results = await read(`${endpoint}?${query}`);
  const set = results.find(item => item.np_communication_id === npwr &&
    (platform ? item.platform?.includes(platform) : platformsOf(item).length > 0));
  if (!set) return null;
  if (!Number.isSafeInteger(set.id) || set.id <= 0) throw new Error("Invalid PSRay catalogue ID");
  return detail(set.id);
}
