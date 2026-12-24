// Older syncs contain applications, bare title IDs and unbound trophy packs in the same list.
// Build a display catalogue from each snapshot, without modifying the underlying backup.
const nonGameNames = [
  "ProsperoStore", "Prospero Store", "YouTube", "YouTube TV", "YouTube Music",
  "Y2JB", "Y2JB Autoloader", "Netflix", "Spotify", "Apple Music", "Apple TV",
  "Apple TV+", "Disney+", "Amazon Prime Video", "Prime Video", "Hulu", "Twitch",
  "Crunchyroll", "Peacock", "Paramount+", "HBO Max", "Max: Stream HBO, TV, & Movies",
  "PS Remote Play", "PlayStation Store", "PlayStation Video", "Media Gallery",
  "Media Player", "Share Factory Studio", "SHAREfactory", "Share Factory",
  "媒体库", "媒体播放器", "媒體保存庫", "多媒體藝廊", "截图相册", "擷取內容相簿",
  "Itemzflow", "Itemzflow Game Manager", "PS5-Xplorer", "PS5-Xplorer 2.0",
  "PS5 Payload Loader", "etaHEN Toolbox", "Homebrew Store", "Apollo Save Tool",
  "Remote Package Installer", "Debug Settings", "Package Installer", "ezRemote Client",
];

const canonical = (s) => String(s ?? "").normalize("NFKC").trim();
const key = (s) => canonical(String(s ?? "").replace(/[™®©]/gu, "")).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
const appNames = new Set(nonGameNames.map(key));
const bareId = /^(?:(?:PPSA|CUSA|NPXS|PPCS|PCAS|PLAS|PCJS|PLJS|PSUP)[\s_-]*[0-9]+(?:[\s_-]*[0-9]+)*|NPWR[\s_-]*[0-9]+(?:[\s_-]*[0-9]+)?|[A-Z]{2}[0-9]{4}-(?:PPSA|CUSA)\d{5}_.+)$/i;
const metadataOnly = new Set(["unknown", "unknowntitle", "untitled", "未知", "未知游戏", "未知标题", "无标题"]);
const nonGameTypes = new Set(["app", "application", "media", "video", "music", "system", "utility", "nongame"]);
const grades = ["platinum", "gold", "silver", "bronze"];

function readable(name, id) {
  const text = canonical(name);
  return Boolean(text && text.toUpperCase() !== id.toUpperCase() && !bareId.test(text) && !metadataOnly.has(key(text)));
}

function isApplication(record) {
  return appNames.has(key(record.name)) ||
    [record.category, record.contentType, record.appCategoryType].some(type => nonGameTypes.has(key(type)));
}

export function makeLibrary(rawGames = [], options = {}) {
  const hiddenIds = new Set(
    Array.isArray(options?.hiddenIds) || options?.hiddenIds instanceof Set
      ? [...options.hiddenIds].map(value => canonical(value).toUpperCase()).filter(Boolean)
      : []
  );
  const byId = new Map();
  const games = [];
  const trophyGames = [];
  const seenPacks = new Set();
  const totals = { earned: 0, total: 0, platinum: 0, gold: 0, silver: 0, bronze: 0 };
  let playtimeSec = 0;
  // Prefer a playable title to a trophy-only alias when both refer to the same pack.
  const sorted = [...rawGames].sort((a, b) => Number(Boolean(a.trophyOnly)) - Number(Boolean(b.trophyOnly))
    || String(b.lastPlayed || "").localeCompare(String(a.lastPlayed || ""))
    || Number(b.playtimeSec || 0) - Number(a.playtimeSec || 0));
  for (const raw of sorted) {
    const id = canonical(raw.titleId);
    if (!id || byId.has(id) || hiddenIds.has(id.toUpperCase()) || isApplication(raw)) continue;
    const name = [raw.name, raw.trophies?.setName].find(value => readable(value, id));
    if (!name || appNames.has(key(name))) continue;
    const packOnly = Boolean(raw.trophyOnly) || /^NPWR\d+(?:_\d+)?$/i.test(id);
    // Some imported titles append this distributor watermark to the localized game name.
    const displayName = String(name).trim().replace(/\s+(?:www\.)?2468c\.com$/i, "").trim();
    const game = { ...raw, titleId: id, name: displayName, trophyOnly: packOnly };
    if (packOnly && !(game.trophies?.total > 0)) continue;
    byId.set(id, game);
    if (!packOnly) {
      games.push(game);
      playtimeSec += Math.max(0, Number(game.playtimeSec) || 0);
    }
    const tr = game.trophies;
    const pack = game.npwr || id;
    if (tr?.supported === false || !(tr?.total > 0) || seenPacks.has(pack)) continue;
    seenPacks.add(pack);
    trophyGames.push(game);
    for (const prop of ["earned", "total", ...grades]) totals[prop] += Number(tr[prop]) || 0;
  }
  return { games, byId, trophyGames, totals, playtimeSec };
}
