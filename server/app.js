import { makeLibrary } from "./library.js";
import { icon, cup, trophyGrades } from "./icons.js?v=psapp-5";
import { storePage, newsSection, newsPage, hydrateNews } from "./ps-discover.js?v=gsap-2";
import { mountAuth, mountConnect } from "./member-ui.js?v=gsap-2";
import { mountFriends } from "./friends-ui.js?v=gsap-2";
import { mountActivity } from "./activity-ui.js?v=gsap-2";
import { avatarImage } from "./profile-avatar.js?v=profile-1";
import { mountProfileEditor } from "./profile-editor.js?v=gsap-2";
import { t, locale, initLanguage, setLanguage, languagePicker, languageStorageKey, appearancePicker,
  fmtNumber, percent, stamp, duration, formatDate, gradeLabel } from "./i18n.js?v=gsap-1";

const appEl = document.getElementById("app");
const isDemo = new URLSearchParams(location.search).get("demo") === "1";
const psTheme = () => document.documentElement.dataset.theme === "playstation";
const sections = { play:"ui.play", trophies:"ui.trophies", stats:"ui.stats", games:"ui.games", search:"ui.search" };
const state = {
  phase: "loading", library: makeLibrary(), summary: {}, details: new Map(),
  account: null, activity: null, socialPreview:null, sessionVersion: 0, authUnavailable: false,
  awardSort: "default", revealedAwards: new Set(),
  platform: "all", sort: "recent", trophyFilter: "all", query: "", searchScope: "mine", searchFocused: false, fetching: false,
  catalog: { games: [], page: 1, perPage: 24, total: 0, totalPages: 0, loading: false, error: "", query: "", platform: "all", loadedKey: "", requestKey: "", requestSeq: 0, controller: null }, catalogDetails: new Map(),
  renderVersion: 0, lastRouteKey: "",
};

const h = value => String(value ?? "").replace(/[&<>"']/g, ch => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]
));
const number = value => Math.max(0, Math.floor(Number(value) || 0));
const clamp = value => Math.min(100, number(value));
function completion(trophies) {
  return trophies.total ? percent(trophies.earned / trophies.total * 100) : "—";
}
const gameLink = (g, tab = "") => `#/game/${encodeURIComponent(g.titleId)}${tab ? "/" + tab : ""}`;
function route() {
  const parts = location.hash.replace(/^#\/?/, "").split("/");
  if (["login", "owner", "register", "connect"].includes(parts[0])) {
    return {page: parts[0], code: parts.length === 2 && /^[A-HJ-NP-Z2-9]{8}$/i.test(parts[1]) ? parts[1].toUpperCase() : ""};
  }
  if (parts[0] === "profile" && parts[1] === "edit" && !isDemo) return {page: "profile-edit"};
  if (["timeline", "recap", "profile"].includes(parts[0])) return {page: parts[0]};
  if (psTheme() && ["store","news"].includes(parts[0])) return {page: parts[0]};
  if ((!isDemo || psTheme()) && parts[0] === "friends") return {page: "friends"};
  if (parts[0] === "game" && parts[1]) {
    let id = "";
    try { id = decodeURIComponent(parts[1]); } catch {}
    return { page: "game", id, tab: parts[2] === "trophies" ? "trophies" : "overview" };
  }
  if (parts[0] === "catalog") {
    if (parts[1]) { let npwr = parts.slice(1).join("/"); try { npwr = decodeURIComponent(npwr); } catch {} return { page: "catalog-detail", npwr }; }
    return { page: "catalog" };
  }
  if (parts[0] === "saves") return { page: "stats" };
  return { page: Object.hasOwn(sections, parts[0]) ? parts[0] : "play" };
}
async function get(url, signal) {
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", signal });
  if (!response.ok) throw Object.assign(new Error("request failed"), { status: response.status });
  return response.json();
}
const viewUrl = key => isDemo ? `./dev/sample-view/${key}.json` :
  `./api/view/${key}${key === "activity" || key.startsWith("game/") ? "?lang=" + locale() : ""}`;
async function loadOverview() {
  const session = state.sessionVersion;
  const optionalView = (key, fallback) => get(viewUrl(key)).catch(err => {
    if (err.status === 404) return fallback;
    throw err;
  });
  const [summary, games] = await Promise.all([
    optionalView("summary", {}), optionalView("games", { games: [] }),
  ]);
  if (session !== state.sessionVersion) return;
  state.summary = summary;
  state.library = makeLibrary(games.games || []);
  state.details.clear();
  state.activity = null;
}
function clearPrivateState() {
  state.sessionVersion++;
  state.account = null;
  state.authUnavailable = false;
  state.activity = null;
  state.library = makeLibrary();
  state.socialPreview = null;
  state.summary = {};
  state.details.clear();
  state.query = "";
  state.searchScope = "mine";
  state.searchFocused = false;
  state.platform = "all";
  state.sort = "recent";
  state.trophyFilter = "all";
  state.revealedAwards.clear();
  state.awardSort = "default";
  clearTimeout(catalogSearchTimer);
  state.catalog.controller?.abort();
  Object.assign(state.catalog,{games:[], query:"", platform:"all", page:1, loadedKey:"", requestKey:"", requestSeq:state.catalog.requestSeq+1, loading:false, error:""});
  state.catalogDetails.clear();
}
async function bootstrap() {
  clearPrivateState();
  const session = state.sessionVersion;
  state.phase = "loading";
  render();
  try {
    const account = isDemo ? {kind: "demo"} : (await get("./api/auth/me")).account;
    if (session !== state.sessionVersion) return;
    if (!isDemo && account?.kind !== "member") {
      state.phase = "login";
      render();
      return;
    }
    state.account = account;
    await loadOverview();
    if (session !== state.sessionVersion) return;
    state.phase = "ready";
  } catch (err) {
    if (session !== state.sessionVersion) return;
    const checkingSession = !isDemo && !state.account;
    clearPrivateState();
    state.authUnavailable = checkingSession && err.status !== 401;
    state.phase = checkingSession || err.status === 401 ? "login" : "error";
  }
  render();
}

const accountEvents = typeof BroadcastChannel === "function" ? new BroadcastChannel("ps5stats.account") : null;
accountEvents?.addEventListener("message", event => {
  if (isDemo || (event.data === "profile-updated" && route().page === "profile-edit")) return;
  bootstrap();
});
window.addEventListener("pageshow", event => { if (event.persisted && !isDemo) bootstrap(); });

// Regional releases can share the same published Store artwork. A synced
// cover always takes precedence, including for titles outside this selection.
const storeArtwork = {
  PPSA21567:"astro", PPSA21564:"astro", PPSA01474:"ratchet", PPSA01473:"ratchet",
  PPSA11386:"bond", PPSA08560:"split", CUSA08392:"detroit", CUSA08344:"detroit",
};
const artworkNames = {
  astro: /astro\s*bot|宇宙机[器械]人|宇宙機[器械]人|アストロボット|아스트로\s*봇/i,
  ratchet: /ratchet|瑞奇|ラチェット|라쳇/i, bond: /007|first light/i,
  split: /split fiction|双影奇境|雙影奇境|スプリット|스플릿/i, detroit: /detroit|底特律|デトロイト|디트로이트/i
};
function storeArt(g, wide = false) {
  const slug = Object.hasOwn(storeArtwork, g.titleId) && storeArtwork[g.titleId];
  return !isDemo && slug && artworkNames[slug].test(g.name)
    ? `./icons/games/${slug}${wide ? "-wide" : ""}.webp` : "";
}
function art(g) {
  if (isDemo && ["PPSA21567", "PPSA01650", "CUSA08392"].includes(g.titleId))
    return `./dev/sample-view/covers/${g.titleId}.webp`;
  if (/^[a-f0-9]{64}$/i.test(g.icon || "")) return `./api/view/img/${encodeURIComponent(g.icon)}`;
  return storeArt(g) || officialImage(g.iconUrl, g.npwr);
}
function cover(g, className = "", priority = false) {
  const url = art(g);
  const alternate = storeArt(g);
  return `<span class="cover ${className}" aria-hidden="true"><span class="cover-fallback">${icon("play", 30)}</span>${
    url ? `<img src="${h(url)}" ${alternate && alternate !== url ? `data-fallback="${h(alternate)}"` : ""} alt="" decoding="async" loading="${priority ? "eager" : "lazy"}">` : ""
  }</span>`;
}
appEl.addEventListener("error", ({target}) => {
  if (!(target instanceof HTMLImageElement)) return;
  if (target.dataset.fallback) {
    target.src = target.dataset.fallback;
    delete target.dataset.fallback;
  } else target.hidden = true;
}, true);
function platform(g) {
  const label = g.platformLabel || (String(g.platform).toLowerCase() === "ps4" ? "PS4" : "PS5");
  if (psTheme() && label === "PS5") return '<span class="platform ps5-badge"><img src="./icons/psapp/ps5.png" alt="PS5"></span>';
  return `<span class="platform${label === "PS4" ? " ps4" : ""}" dir="ltr">${h(label)}</span>`;
}
const brandLogo = size => `<img class="brand-mark" src="./icons/icon-192.png?v=blue-logo-1" width="${size}" height="${size}" alt="">`;
const avatar = (large = false) => `<span class="avatar${large ? " avatar-large" : ""}" aria-hidden="true">${icon("play", large ? 31 : 21)}${avatarImage(state.account)}</span>`;
const player = () => state.account?.displayName || state.summary.users?.find(u => u?.name)?.name || state.account?.username || t("ui.player");
const editProfileLink = (className, glyph = "compose") => isDemo ? "" :
  `<a href="#/profile/edit" class="${className}">${icon(glyph, 17)}<span>${h(t("profile.edit"))}</span></a>`;
function grades(counts, large = false) {
  const items = trophyGrades.map(grade => {
    const count = number(counts[grade]);
    const formatted = fmtNumber(count);
    const locked = grade === "platinum" && count === 0;
    const label = h(`${gradeLabel(grade)} · ${formatted}${locked ? " · " + t("ui.unearned") : ""}`);
    return `<span class="grade${locked ? " grade-unearned" : ""}" role="img" aria-label="${label}" title="${label}">${cup(grade, large ? 30 : 20)}<span>${formatted}</span></span>`;
  });
  return `<span class="grades${large ? " grades-large" : ""}">${items.join("")}</span>`;
}
function trophyRow(g, hasData, {detail = false, current = false} = {}) {
  const tr = g.trophies || {};
  const counts = Object.fromEntries(trophyGrades.map(grade => [grade, tr.counts?.[grade] ?? tr[grade] ??
    tr.list?.filter(award => award.earned && award.grade === grade).length ?? 0]));
  const fraction = detail && hasData ? `<small class="trophy-fraction" dir="ltr">${fmtNumber(tr.earned)} / ${fmtNumber(tr.total)}</small>` : "";
  const body = `<span class="cup-label"><span>${h(t("ui.trophies"))}<span class="visually-hidden"> · ${h(g.name)}</span> ${fraction}</span>
    ${grades(counts)}${hasData ? "" : `<small>${h(t("games.noTrophyData"))}</small>`}</span>`;
  if (!hasData) return `<div class="trophy-foot trophy-unavailable">${body}</div>`;
  return current ? `<div class="trophy-foot">${body}</div>` : `<a class="trophy-foot" href="${gameLink(g, "trophies")}">${body}${icon("right", 16)}</a>`;
}
function buttonIcon(action, label, glyph) {
  return `<button type="button" class="icon-button" data-action="${action}" title="${h(label)}" aria-label="${h(label)}">${icon(glyph, 22)}</button>`;
}
function navigation(page) {
  const appTabs = [["play","ui.play"],["friends","discover.social"],["store","PS Store"],["games","ui.games"],["search","ui.search"]];
  const selected = psTheme() && ["profile","news","stats","trophies"].includes(page) ? "play" : page;
  return `<nav class="primary-nav" aria-label="${h(t("games.primaryNav"))}">${(psTheme() ? appTabs : Object.entries(sections)).map(([k, label]) => {
    const active = selected === k;
    return `<a class="nav-item${active ? " active" : ""}" ${active ? 'aria-current="page"' : ""} href="#/${k}">
      <span class="nav-icon">${icon(k === "stats" ? "chart" : k, 24)}${k === "friends" && state.socialPreview?.incoming ? `<small class="ps-tab-count">${fmtNumber(state.socialPreview.incoming)}</small>` : ""}</span><span>${k === "store" ? label : h(t(label))}</span></a>`;
  }).join("")}</nav>`;
}
function syncAppBarScroll() {
  const bar = document.querySelector(".appbar");
  if (bar) bar.classList.toggle("scrolled", window.scrollY > 18);
}
function shell(page, content, inlineTitle = "", enterAnim = "") {
  const navTitle = inlineTitle || (Object.hasOwn(sections, page) ? t(sections[page]) : "");
  const mainCls = `page page-${page}${enterAnim ? " " + enterAnim : ""}`;
  if (psTheme()) {
    const home = route().page === "play";
    const playerBar = home ? `<header class="appbar ps-playerbar"><div class="bar-inner"><a class="ps-player" href="#/profile">${avatar()}<span>${h(player())}</span></a>
      <div class="bar-tools">${buttonIcon("activity", t("ui.activity"), "bell")}${buttonIcon("settings", t("ui.settings"), "settings")}</div></div></header>` : "";
    return `${playerBar}<main id="main" class="${mainCls} ps-page" tabindex="-1">${content}</main>${navigation(page)}
      <dialog id="sheet" class="sheet" aria-labelledby="sheet-title"></dialog><div id="notice" class="notice" role="status" hidden></div>`;
  }
  return `<header class="appbar${window.scrollY > 18 ? " scrolled" : ""}"><div class="bar-inner">
    <a class="wordmark" href="#/play" aria-label="${h(t("ui.title"))} · ${h(t("games.home"))}">${brandLogo(38)}<span dir="ltr">${h(t("ui.title"))}</span></a>
    ${navigation(page)}
    <div class="account-bar">
      <button class="player-link${state.account?.avatarHash ? " has-photo" : ""}" data-action="profile">${brandLogo(28)}${avatar()}<span dir="auto">${h(player())}</span></button>
      ${navTitle ? `<span class="bar-inline-title" aria-hidden="true">${h(navTitle)}</span>` : ""}
      <div class="bar-tools">${isDemo ? "" : `<a class="icon-button friends-link" href="#/friends" title="${h(t("friends.title"))}" aria-label="${h(t("friends.title"))}" ${page === "friends" ? 'aria-current="page"' : ""}>${icon("friends",20)}</a>`}${buttonIcon("activity", t("ui.activity"), "bell")}${buttonIcon("settings", t("ui.settings"), "settings")}</div>
    </div>
  </div></header><main id="main" class="${mainCls}" tabindex="-1">${content}</main>
  <dialog id="sheet" class="sheet" aria-labelledby="sheet-title"></dialog><div id="notice" class="notice" role="status" hidden></div>`;
}
function sectionHead(title, link, label) {
  return `<div class="section-heading"><h2>${h(title)}</h2>${link ? `<a href="${link}" class="text-link">${h(label)}${icon("right", 15)}</a>` : ""}</div>`;
}
function empty(glyph, title, note = "", link = "") {
  return `<div class="empty">${icon(glyph, 34)}<h2>${h(title)}</h2>${note ? `<p>${h(note)}</p>` : ""}${link}</div>`;
}
function gameCard(g, {detail = false, trophyTab = false, target = "", priority = false} = {}) {
  const tr = g.trophies || {};
  const hasData = tr.supported !== false && number(tr.total) > 0;
  const progress = hasData ? (tr.progress == null ? completion(tr) : percent(tr.progress)) : "—";
  const heading = detail ? "h1" : "h2";
  const playtime = g.playtimeSec == null || (g.trophyOnly && !g.playtimeSec) ? "—" : duration(g.playtimeSec, psTheme());
  const summary = `${cover(g, "recent-cover", priority || detail)}<div class="recent-info">${platform(g)}<${heading} dir="auto">${h(g.name)}</${heading}>
    <dl class="game-stats"><div><dt>${h(t("games.trophyProgress"))}</dt><dd>${icon("chart",14)}<span>${progress}</span></dd></div>
    <div><dt>${h(t("ui.playtime"))}</dt><dd translate="no">${icon("clock",14)}<span>${h(playtime)}</span></dd></div></dl></div>`;
  return `<article class="recent-card${detail ? " game-summary" : ""}" data-game="${h(g.titleId)}">${detail ? `<header class="recent-game">${summary}</header>` :
    `<a class="recent-game tap-card" href="${target || gameLink(g)}">${summary}</a>`}${trophyRow(g, hasData, {detail, current:trophyTab})}</article>`;
}
const recentCard = (g, index) => gameCard(g, {priority:index === 0});
function profilePanel() {
  const lib = state.library;
  return `<div class="profile-panel"><div class="profile-identity">${avatar(true)}<div><strong dir="auto">${h(player())}</strong><small>PlayStation 5</small></div></div>
    <dl class="profile-numbers"><div><dt>${h(t("games.totalPlaytime"))}</dt><dd>${duration(lib.playtimeSec)}</dd></div><div><dt>${h(t("games.gameCount"))}</dt><dd>${fmtNumber(lib.games.length)}</dd></div><div><dt>${h(t("ui.earned"))}</dt><dd>${fmtNumber(lib.totals.earned)}</dd></div></dl>
    <a class="profile-cups tap-card" href="#/trophies"><span>${h(t("ui.myTrophies"))} ${icon("right", 16)}</span>${grades(lib.totals, true)}</a></div>`;
}
function profilePage() {
  const links = [["games","games","ui.games"],["stats","chart","ui.stats"],["trophies","trophies","ui.myTrophies"]];
  if (!isDemo) links.push(["recap","clock","ui.recap"],["timeline","trophies","ui.timeline"],["connect","sync","ui.connect"]);
  return `<div class="page-heading"><h1>${h(t("ui.profile"))}</h1><div class="profile-heading-actions">${editProfileLink("profile-edit-link")}${psTheme() ? buttonIcon("settings", t("ui.settings"), "settings") : ""}</div></div>
    ${profilePanel()}<div class="profile-shortcuts">${links.map(([page,glyph,key]) =>
      `<a class="tap-card" href="#/${page}">${icon(glyph,17)}<span>${h(t(key))}</span>${icon("right",14)}</a>`).join("")}</div>`;
}
function appPlayFeed(recent, emptyFeed) {
  if (!recent.length) return `${emptyFeed}${newsSection()}`;
  // Sync records describe past sessions. Only label the latest as last played.
  const newest = recent[0];
  const following = recent.slice(1);
  return `<div class="ps-play-feed"><section><div class="page-heading"><h1>${h(t(following.length ? "games.lastPlayed" : "games.recentGames"))}</h1></div>
    ${gameCard(newest, {priority:true})}</section>${following.length ? `<section>${sectionHead(t("games.recentGames"), "#/games", t("ui.games"))}
    <div class="ps-game-rail">${following.map(recentCard).join("")}</div></section>` : ""}${isDemo ? "" : '<section data-ps-friends hidden></section>'}${newsSection()}</div>`;
}
async function showFriendPreview() {
  const shelf = document.querySelector("[data-ps-friends]");
  if (!shelf) return;
  const session = state.sessionVersion;
  let preview = state.socialPreview;
  if (!preview || Date.now() - preview.at > 60000) {
    try {
      const data = await get("./api/member/friends");
      if (session !== state.sessionVersion || !shelf.isConnected) return;
      preview = {players:(data.friends || []).slice(0,3), incoming:(data.incoming || []).length, at:Date.now()};
      state.socialPreview = preview;
    } catch { return; }
  }
  if (preview.players.length) {
    const people = preview.players.map((friend,i) => `<span class="friends-avatar swatch-${i}">${h(Array.from(friend.displayName || friend.username || "?")[0])}${avatarImage(friend)}</span>`).join("");
    shelf.innerHTML = `${sectionHead(t("friends.title"))}<a class="ps-friends-card" href="#/friends"><span class="ps-friend-faces" aria-hidden="true">${people}</span>
      <span>${h(t("friends.my_friends"))}</span>${icon("right",14)}</a>`;
    shelf.hidden = false;
  }
  const social = document.querySelector('.primary-nav a[href="#/friends"] .nav-icon');
  if (preview.incoming && social && !social.querySelector(".ps-tab-count")) social.insertAdjacentHTML("beforeend", `<small class="ps-tab-count">${fmtNumber(preview.incoming)}</small>`);
}
function playPage() {
  const lib = state.library;
  const recent = lib.games.filter(g => g.lastPlayed || g.playtimeSec > 0).slice(0, 5);
  const emptyFeed = state.account?.kind === "member" && !state.summary.lastSyncAt
    ? empty("games", t("games.importFirst"), t("games.connectImport"), `<a class="primary-button" href="#/connect">${h(t("ui.connect"))}</a>`)
    : empty("play", t("ui.noPlay"), t("games.syncToView"));
  if (psTheme()) return appPlayFeed(recent, emptyFeed);
  const mostPlayed = [...lib.games].sort((a,b) => number(b.playtimeSec) - number(a.playtimeSec))[0];
  return `<div class="play-layout"><div class="play-feed"><div class="page-heading"><h1>${h(t("games.recentGames"))}</h1><a class="text-link" href="#/games">${h(t("ui.games"))} ${icon("right", 15)}</a></div>
    ${recent.length ? `<div class="recent-list">${recent.map(recentCard).join("")}</div>` : emptyFeed}</div>
    <aside class="play-aside">${sectionHead(t("ui.profile"), "#/stats", t("ui.stats"))} ${profilePanel()}
    ${isDemo ? "" : `<div class="profile-shortcuts"><a class="tap-card" href="#/recap">${icon("chart", 16)}<span>${h(t("ui.recap"))}</span>${icon("right", 14)}</a><a class="tap-card" href="#/timeline">${icon("trophies", 16)}<span>${h(t("ui.timeline"))}</span>${icon("right", 14)}</a></div>`}
<div class="aside-ranking">${sectionHead(t("games.mostPlayed"), "#/stats", t("ui.stats"))}${mostPlayed?.playtimeSec > 0 ? `<div class="inset-group"><a class="compact-game tap-card" href="${gameLink(mostPlayed)}">${cover(mostPlayed)}<span><strong>${h(mostPlayed.name)}</strong><small>${duration(mostPlayed.playtimeSec)}</small></span>${icon("right", 16)}</a></div>` : `<p class="muted">${h(t("ui.noPlay"))}</p>`}</div></aside></div>`;
}
function controls(options, value, attribute, label) {
  return `<div class="segments" role="group" aria-label="${label}">${options.map(([k, name]) =>
    `<button type="button" data-${attribute}="${k}" aria-pressed="${k === value}">${h(name)}</button>`).join("")}</div>`;
}
function sortGames(games) {
  const copy = [...games];
  if (state.sort === "time") copy.sort((a, b) => number(b.playtimeSec) - number(a.playtimeSec));
  if (state.sort === "name") copy.sort((a, b) => a.name.localeCompare(b.name, locale(), { numeric: true }));
  return copy;
}
function gamesPage() {
  const all = state.library.games;
  const ps5Count = all.filter(g => String(g.platform).toLowerCase() !== "ps4").length;
  const ps4Count = all.filter(g => String(g.platform).toLowerCase() === "ps4").length;
  const list = sortGames(all.filter(g => state.platform === "all" || String(g.platform).toLowerCase() === state.platform));
  return `<div class="page-heading"><h1>${h(t("ui.games"))}</h1></div>
    <div class="library-toolbar">${controls([["all",`${t("ui.all")} (${fmtNumber(all.length)})`],["ps5",`PS5 (${fmtNumber(ps5Count)})`],["ps4",`PS4 (${fmtNumber(ps4Count)})`]], state.platform, "platform", t("games.platformFilter"))}</div>
    <div class="library-meta"><p class="count-label">${t("games.count", { count: number(list.length) })}</p>
      <label class="sort-control">${icon("sort", 16)}<select aria-label="${h(t("games.sortGames"))}" id="sort-games">
      ${[["recent",t("games.recentlyPlayed")],["time",t("ui.playtime")],["name",t("games.gameName")]].map(([k,t])=>`<option value="${k}" ${k === state.sort ? "selected" : ""}>${h(t)}</option>`).join("")}</select></label></div>
    ${list.length ? `<div class="summary-grid">${list.map(recentCard).join("")}</div>` : empty("games", t("games.emptyLibrary"), t("games.syncOrSwitch"))}`;
}
function trophiesPage() {
  const { totals, trophyGames } = state.library;
  return `<div class="page-heading"><h1>${h(t("ui.trophies"))}</h1>${isDemo ? "" : `<a class="text-link" href="#/catalog">${h(t("ui.catalog"))} ${icon("right",15)}</a>`}</div><div class="content-lane">
    <div class="trophy-overview"><div>${icon("trophies",25)}<h2>${h(t("ui.earned"))}</h2><strong>${fmtNumber(totals.earned)}</strong></div>${grades(totals, true)}</div>
    ${sectionHead(t("games.gameTrophiesTitle"), isDemo ? "" : "#/timeline", t("ui.timeline"))}${trophyGames.length ? `<div class="recent-list">${trophyGames.map(g => gameCard(g, {target:gameLink(g,"trophies")})).join("")}</div>` : empty("trophies",t("ui.noTrophies"))}</div>`;
}
function statsPage() {
  const { games, playtimeSec, totals } = state.library;
  const sorted = games.filter(g => number(g.playtimeSec) > 0).sort((a,b) => number(b.playtimeSec) - number(a.playtimeSec));
  return `<div class="page-heading"><h1>${h(t("ui.stats"))}</h1>${isDemo ? "" : `<a class="text-link" href="#/recap">${h(t("ui.recap"))} ${icon("right",15)}</a>`}</div><div class="content-lane">
    <dl class="stat-strip"><div><dt>${h(t("games.totalPlaytime"))}</dt><dd>${duration(playtimeSec)}</dd></div>
      <div><dt>${h(t("games.gameCount"))}</dt><dd>${fmtNumber(games.length)}</dd></div><div><dt>${h(t("games.completionRate"))}</dt><dd>${completion(totals)}</dd></div></dl>
    ${sectionHead(t("games.playtimeRanking"))}${sorted.length ? `<div class="row-list inset-group">${sorted.map(g => `<a href="${gameLink(g)}" class="trophy-game tap-card" data-game="${h(g.titleId)}">${cover(g)}
      <span class="row-copy"><strong>${h(g.name)}</strong><small>${duration(g.playtimeSec)}</small><span class="progress-track"><span style="width:${clamp(Math.round(number(g.playtimeSec)/number(sorted[0].playtimeSec)*100))}%"></span></span></span>${icon("right",16)}</a>`).join("")}</div>` : empty("clock",t("ui.noPlay"))}</div>`;
}
function searchResults() {
  if (state.searchScope === "catalog" && !isDemo) {
    Object.assign(platformLabels, Object.fromEntries(localizedCatalogPlatforms()));
    return `<div class="catalog-toolbar">${controls(localizedCatalogPlatforms(), state.catalog.platform, "catalog-platform", t("reference.platform"))}</div>
      <div id="catalog-results" aria-live="polite" aria-busy="false"></div>`;
  }
  const fold = str => String(str || "").normalize("NFKC").toLocaleLowerCase(locale());
  const q = fold(state.query.trim());
  if (!q) {
    const count = state.library.games.length;
    return empty(
      "search",
      t(count ? "games.searchMyGames" : "games.noSearchGames"),
      count ? `${t("games.allSyncedGames")} · ${fmtNumber(count)}` : "",
      count ? `<a class="text-link" href="#/games">${h(t("ui.games"))} ${icon("right", 15)}</a>` : ""
    );
  }
  const list = state.library.games.filter(g => fold(g.name).includes(q) || fold(g.titleId).includes(q) || fold(g.npwr).includes(q));
  const label = t("games.searchResults", { count: number(list.length) });
  return `<p class="count-label">${h(label)}</p>${list.length ? `<div class="summary-grid">${list.map(recentCard).join("")}</div>` :
    empty("search", t("games.noMatch"), t("games.tryOtherWords"))}`;
}
function searchPage() {
  const catalogMode = state.searchScope === "catalog" && !isDemo;
  const activeQuery = catalogMode ? state.catalog.query : state.query;
  const focused = state.searchFocused || Boolean(activeQuery);
  const placeholder = catalogMode ? t("reference.searchPlaceholder") : t("games.searchMyGames");
  return `<div class="page-heading"><h1>${h(t("ui.search"))}</h1></div>
    <div class="search-row${focused ? " focused" : ""}"><label class="search-box">${icon("search",18)}<input type="search" autocomplete="off" id="game-search" value="${h(activeQuery)}" placeholder="${h(placeholder)}" aria-label="${h(t("games.searchGameName"))}"><button type="button" class="search-clear" data-action="clear-search" aria-label="${h(t("ui.clear"))}"${activeQuery ? "" : " hidden"}>${icon("close",13)}</button></label><button type="button" class="search-cancel" data-action="cancel-search">${h(t("ui.cancel"))}</button></div>
    ${isDemo ? "" : `<div class="library-toolbar search-scope-bar">${controls([["mine",`${t("games.myGames")} (${fmtNumber(state.library.games.length)})`],["catalog",t("ui.catalog")]], state.searchScope, "search-scope", t("games.searchScope"))}</div>`}
    <div id="search-results" aria-live="polite">${searchResults()}</div>`;
}

function dailyChart(daily) {
  const days = (daily || []).slice(-30);
  if (!days.some(d => number(d.seconds))) return "";
  const max = Math.max(...days.map(d => number(d.seconds)));
  const total = days.reduce((s,d) => s + number(d.seconds),0);
  return `<div class="chart-caption">${h(t("games.last30Total"))} <b>${duration(total)}</b></div><div class="chart" role="img" aria-label="${h(t("games.last30Aria", { duration: duration(total) }))}">${days.map(d =>
    `<span title="${h(formatDate(d.date))} · ${duration(d.seconds)}" style="height:${Math.max(3, Math.round(number(d.seconds)/max*100))}%"></span>`).join("")}</div>
    <div class="chart-dates"><span>${h(formatDate(days[0].date))}</span><span>${h(formatDate(days.at(-1).date))}</span></div>`;
}
function gameOverview(d) {
  const sessions = d.sessions || [];
  const chartHtml = dailyChart(d.dailyPlaytime);
  const lastPlayed = `<div class="inset-group compact-stats"><div class="inset-row no-thumb"><span>${h(t("games.lastPlayed"))}</span><strong class="row-value">${d.lastPlayed ? h(stamp(d.lastPlayed)) : h(t("ui.noRecord"))}</strong></div></div>`;
  return `<div class="detail-columns"><section>${sectionHead(t("ui.playtime"))}${lastPlayed}${chartHtml ? `<div class="detail-box">${chartHtml}</div>` : `<p class="muted inset">${h(t("activity.noDailyRecord"))}</p>`}</section>
    ${sessions.length ? `<section>${sectionHead(t("games.recentSessions"))}<div class="row-list inset-group">${sessions.slice(0,20).map(s =>
      `<div class="history-row">${icon("clock",18)}<span><strong>${h(stamp(s.start))}</strong><small>${s.crash ? h(t("games.crashed")) : h(t("games.endedAt"))} ${h(stamp(s.end))}</small></span><b>${duration(s.durationSec)}</b></div>`).join("")}</div></section>` : ""}</div>`;
}
function trophyImage(trophy, npwr) {
  if (isDemo) return "";
  if (/^[a-f0-9]{64}$/i.test(trophy.icon || "")) return `./api/view/img/${trophy.icon}`;
  return officialImage(trophy.iconUrl,npwr);
}

function trophyEntry(trophy, npwr) {
  const spoiler = trophy.hidden && !trophy.earned;
  const hidden = spoiler && !state.revealedAwards.has(trophy.id);
  const grade = trophyGrades.includes(trophy.grade) ? trophy.grade : null;
  const label = gradeLabel(grade);
  const name = hidden ? t("ui.hiddenTrophy") : trophy.name;
  const src = hidden ? "" : trophyImage(trophy, npwr);
  const status = trophy.earned ? (trophy.earnedAt ? t("games.earnedAt", { date: stamp(trophy.earnedAt) }) : t("ui.earned")) : t("ui.unearned");
  return `<div class="trophy-entry"><span class="award-art">${hidden ? icon("lock",22) : grade ? cup(grade,30) : icon("trophies",25)}${src ? `<img loading="lazy" decoding="async" referrerpolicy="no-referrer" src="${h(src)}" alt="">` : ""}</span><span class="row-copy">
    <strong dir="auto">${h(name || label)}</strong>${!hidden && trophy.detail ? `<span class="award-desc" dir="auto">${h(trophy.detail)}</span>` : ""}
    <small>${h(name ? label : t("games.namePending"))} · ${h(status)}</small></span>
    ${spoiler && (trophy.name || trophy.detail) ? `<button class="text-link" data-award-reveal="${number(trophy.id)}">${h(hidden ? t("ui.show") : t("ui.hide"))}</button>` : ""}</div>`;
}

function detailTrophies(d) {
  const tr = d.trophies || {};
  if (tr.supported === false) return empty("trophies",t("games.noTrophyData"),d.platform?.toLowerCase() === "ps4" ? t("games.ps4Trophies") : "");
  if (!tr.total) return empty("trophies",t("ui.noTrophies"));
  const list = Array.isArray(tr.list) ? tr.list : [];
  const selected = list.filter(t => state.trophyFilter === "all" || Boolean(t.earned) === (state.trophyFilter === "earned"));
  if (state.awardSort === "date") selected.sort((a,b)=>(Date.parse(b.earnedAt)||0)-(Date.parse(a.earnedAt)||0) || Number(b.earned)-Number(a.earned));
  if (state.awardSort === "grade") {
    const order = {platinum:0, gold:1, silver:2, bronze:3};
    selected.sort((a,b)=>(order[a.grade]??4)-(order[b.grade]??4) || a.id-b.id);
  }
  const visible = selected.filter(t => t.name || t.hidden || t.earned);
  const unnamed = selected.length - visible.length;
  return `<div class="content-lane"><div class="library-toolbar">${controls([["all",t("ui.all")],["earned",t("ui.earned")],["unearned",t("ui.unearned")]],state.trophyFilter,"filter",t("games.trophyFilter"))}
    <label class="sort-control">${icon("sort",18)}<select id="sort-awards" aria-label="${h(t("games.sortTrophies"))}">${[["default",t("games.defaultOrder")],["date",t("games.earnedTime")],["grade",t("games.trophyGrade")]].map(([k,v])=>`<option value="${k}" ${k===state.awardSort?"selected":""}>${h(v)}</option>`).join("")}</select></label></div>
    ${visible.length ? `<div class="row-list trophy-list">${visible.map(t => trophyEntry(t, d.npwr)).join("")}</div>` : ""}
    ${unnamed ? `<p class="muted inset">${h(t("games.unnamedTrophies", { count: number(unnamed) }))}</p>` : ""}
    ${!selected.length ? `<p class="muted inset">${h(t("games.noTrophiesFilter"))}</p>` : ""}</div>`;
}
function detailPage(d, g, tab) {
  const tr = {...g.trophies, ...d.trophies};
  const back = `<a class="back-link" href="${g.trophyOnly ? "#/trophies" : "#/games"}">${icon("back",18)}${h(g.trophyOnly ? t("ui.trophies") : t("ui.games"))}</a>`;
  const trophyLabel = tr.total ? `${t("ui.trophies")} (${fmtNumber(tr.earned)}/${fmtNumber(tr.total)})` : t("ui.trophies");
  const nav = [["overview",t("games.overview")],["trophies",trophyLabel]];
  const record = {...g, playtimeSec:d.playtimeSec ?? g.playtimeSec, icon:d.icon || g.icon, trophies:tr};
  const banner = psTheme() ? storeArt(g,true) : "";
  return `<div class="game-detail">${back}${banner ? `<img class="ps-game-banner" src="${h(banner)}" alt="">` : ""}
    ${gameCard(record, {detail:true, trophyTab:tab === "trophies"})}
    <nav class="detail-nav detail-segments" aria-label="${h(t("games.gameDetails"))}">${nav.map(([k,label])=>`<a href="${gameLink(g,k === "overview" ? "" : k)}" ${k === tab ? 'aria-current="page"' : ""}>${h(label)}</a>`).join("")}</nav>
    ${tab === "trophies" ? detailTrophies({...d,trophies:tr}) : gameOverview(d)}</div>`;
}

function loading(label) { return `<div class="status-view" role="status"><span class="spinner"></span><p>${label}</p></div>`; }
const retryDetail = () => `<button class="primary-button" data-action="retry-detail">${t("ui.retry")}</button>`;
const catalogPlatforms = [["all","ui.all"], ["PS5","PS5"], ["PS4","PS4"], ["PS3","PS3"], ["PSVITA","PS Vita"], ["PSPC","PC"]];
const localizedCatalogPlatforms = () => catalogPlatforms.map(([value,label]) => [value, label.startsWith("ui.") ? t(label) : label]);
const platformLabels = Object.fromEntries(catalogPlatforms);
const catalogKey = () => JSON.stringify([locale(), state.catalog.query.normalize("NFKC").trim(), state.catalog.platform, state.catalog.page]);

function officialImage(url, npwr) {
  if (typeof url !== "string" || !/^NPWR\d{5}_\d{2}$/.test(npwr)) return "";
  const modern = `https://psnobj.prod.dl.playstation.net/psnobj/${npwr}/`;
  const legacy = `https://image.api.playstation.com/trophy/np/${npwr}_`;
  if (url.startsWith(modern) && /^[a-z0-9-]+\.(png|jpe?g|webp)$/i.test(url.slice(modern.length))) return url;
  return url.startsWith(legacy) && /^[a-f0-9]+\/[a-f0-9]+\.png$/i.test(url.slice(legacy.length)) ? url : "";
}
function catalogArt(url, npwr, fallback) {
  const src = officialImage(url, npwr);
  return fallback + (src ? `<img src="${h(src)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : "");
}
function catalogCard(game) {
  const platforms = game.platforms.map(p => platformLabels[p] || p).join(" · ");
  return `<a class="catalog-card" href="#/catalog/${encodeURIComponent(game.npwr)}" data-npwr="${h(game.npwr)}">
    <span class="catalog-art">${catalogArt(game.iconUrl,game.npwr,icon("trophies",24))}</span>
    <span class="catalog-card-copy"><strong dir="auto">${h(game.name)}</strong><span><bdi dir="ltr">${h(platforms)}</bdi> · ${t("ui.trophies")} · ${fmtNumber(game.total)}</span><small dir="ltr">${h(game.npwr)}</small></span>
    ${icon("right",15)}</a>`;
}
function catalogPage() {
  const c = state.catalog;
  Object.assign(platformLabels, Object.fromEntries(localizedCatalogPlatforms()));
  return `<div class="page-heading"><h1>${h(t("ui.catalog"))}</h1><a class="text-link" href="#/trophies">${h(t("ui.myTrophies"))} ${icon("right",15)}</a></div>
    <label class="search-box catalog-search">${icon("search",20)}<input id="catalog-search" type="search" maxlength="120" value="${h(c.query)}"
    placeholder="${h(t("reference.searchPlaceholder"))}" aria-label="${h(t("reference.searchPlaceholder"))}" autocomplete="off"></label>
    <div class="catalog-toolbar">${controls(localizedCatalogPlatforms(),c.platform,"catalog-platform",t("reference.platform"))}</div>
    <div id="catalog-results" aria-live="polite" aria-busy="false"></div>`;
}
function drawCatalogResults() {
  const el = document.getElementById("catalog-results");
  if (!el) return;
  const c = state.catalog;
  document.querySelectorAll("[data-catalog-platform]").forEach(btn => btn.setAttribute("aria-pressed", String(btn.dataset.catalogPlatform === c.platform)));
  el.setAttribute("aria-busy", String(c.loading));
  if (c.loading) {
    el.innerHTML = `<p class="catalog-message muted" role="status">${h(t("reference.loading"))}</p>`;
    return;
  }
  if (c.error) {
    el.innerHTML = empty("sync",t("reference.error"),"",`<button class="primary-button" data-action="catalog-retry">${h(t("ui.retry"))}</button>`);
    return;
  }
  const filter = c.query.trim() || c.platform !== "all";
  const count = `${t(filter ? "reference.matches" : "reference.trophySets")} · ${fmtNumber(c.total)}`;
  el.innerHTML = `<p class="catalog-count"><strong>${h(count)}</strong><span>${h(t("reference.source"))} · PSRay${c.stale ? ` · ${h(t("reference.cached"))}` : ""}</span></p>${c.games.length
    ? `<div class="catalog-grid">${c.games.map(catalogCard).join("")}</div>`
    : empty("search",t("reference.noResults"),t("reference.noResultsHint"))}
    ${c.totalPages > 1 ? `<nav class="pagination" aria-label="${h(t("reference.pagination"))}"><button type="button" data-catalog-page="prev" ${c.page <= 1 ? "disabled" : ""}>${h(t("reference.previous"))}</button>
    <span>${fmtNumber(c.page)} / ${fmtNumber(c.totalPages)}</span>
    <button type="button" data-catalog-page="next" ${c.page >= c.totalPages ? "disabled" : ""}>${h(t("reference.next"))}</button></nav>` : ""}`;
}
async function loadCatalog(force = false) {
  const routePage = route().page;
  const inCatalogSearch = routePage === "search" && state.searchScope === "catalog";
  if (isDemo || state.phase !== "ready" || (routePage !== "catalog" && !inCatalogSearch)) return;
  const c = state.catalog, key = catalogKey();
  if (c.requestKey === key) return;
  c.controller?.abort();
  const seq = ++c.requestSeq;
  if (!force && c.loadedKey === key) {
    c.requestKey = ""; c.loading = false; drawCatalogResults(); return;
  }
  const controller = new AbortController();
  Object.assign(c,{controller, requestKey:key, loading:true, error:""});
  drawCatalogResults();
  const params = new URLSearchParams({page:String(c.page), lang:locale()});
  if (c.query.trim()) params.set("q",c.query.trim());
  if (c.platform !== "all") params.set("platform",c.platform);
  try {
    const data = await get(`./api/view/trophy-reference?${params}`, controller.signal);
    if (seq !== c.requestSeq || key !== catalogKey()) return;
    Object.assign(c,{games:data.games, total:data.total, totalPages:data.totalPages, stale:Boolean(data.stale), loadedKey:key});
  } catch (err) {
    if (err.name === "AbortError" || seq !== c.requestSeq || key !== catalogKey()) return;
    if (err.status === 401) { clearPrivateState(); state.phase = "login"; render(); return; }
    c.error = "unavailable"; c.loadedKey = key;
  } finally {
    if (seq === c.requestSeq) { c.requestKey = ""; c.loading = false; drawCatalogResults(); }
  }
}
function referenceRow(row, npwr, revealed = false) {
  const hidden = row.hidden && !revealed;
  const grade = trophyGrades.includes(row.grade) ? row.grade : null;
  return `<div class="trophy-entry catalog-row" data-id="${number(row.id)}" data-hidden="${Boolean(hidden)}">
    <span class="award-art">${hidden ? icon("lock",22) : catalogArt(row.iconUrl,npwr,cup(grade,28))}</span>
    <span class="row-copy"><strong tabindex="-1">${h(hidden ? t("ui.hiddenTrophy") : row.name)}</strong>
    ${!hidden && row.detail ? `<span class="award-desc">${h(row.detail)}</span>` : ""}
    <small>${h(gradeLabel(grade))} · <bdi dir="ltr">PSN ID ${number(row.id)}</bdi></small></span>
    ${hidden ? `<button type="button" class="text-link" data-reveal="${number(row.id)}" aria-label="${h(t("reference.revealHidden", {id:number(row.id)}))}">${h(t("ui.show"))}</button>` : ""}</div>`;
}
function catalogDetailPage(data) {
  const labels = data.platforms.map(p => platformLabels[p] || p).join(" · ");
  const owned = state.library.trophyGames.find(g => g.npwr === data.npwr)
    || state.library.games.find(g => g.npwr === data.npwr);
  const summary = owned || {titleId:data.npwr, name:data.name, npwr:data.npwr, platformLabel:labels, iconUrl:data.iconUrl};
  const language = (() => { try { return new Intl.DisplayNames([locale()], {type:"language"}).of(data.language) || data.language; } catch { return data.language; } })();
  const source = /^https:\/\/psray\.net\/trophies\/\d+\?lang=[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(data.sourceUrl) ?
    `<a class="text-link" href="${h(data.sourceUrl)}" target="_blank" rel="noopener noreferrer">PSRay</a>` : "PSRay";
  return `<a class="back-link" href="#/catalog">${icon("back",18)}${h(t("ui.catalog"))}</a>
    ${gameCard(summary, {detail:true})}
    <p class="catalog-source muted"><bdi dir="ltr">${h(data.npwr)}</bdi> · ${t("ui.trophies")} · ${fmtNumber(data.total)} · ${h(language)} · ${source}${data.stale ? ` · ${h(t("reference.cached"))}` : ""}</p>
    ${data.groups.map(group => {
      const rows = data.rows.filter(row => row.groupId === group.id);
      const title = group.id === "default" ? t("reference.baseGame") : group.name;
      return `<section class="catalog-group"><div class="section-heading"><h2 dir="auto">${h(title)}</h2><span class="muted">${t("ui.trophies")} · ${fmtNumber(rows.length)}</span></div>
        <div class="row-list">${rows.map(row => referenceRow(row,data.npwr)).join("")}</div></section>`;
    }).join("")}`;
}
async function loadCatalogDetail(npwr) {
  const lang = locale();
  const cacheKey = `${lang}:${npwr}`;
  const cached = state.catalogDetails.get(cacheKey);
  if (cached && Date.now() < cached.at + 10 * 60000) return cached.data;
  const data = await get(`./api/view/trophy-reference/${encodeURIComponent(npwr)}?lang=${encodeURIComponent(lang)}`);
  if (lang !== locale()) return null;
  if (state.catalogDetails.size >= 40) state.catalogDetails.delete(state.catalogDetails.keys().next().value);
  state.catalogDetails.set(cacheKey,{at:Date.now(),data});
  return data;
}
function showNotice(text) {
  const el = document.getElementById("notice");
  if (!el) return;
  el.textContent = text; el.hidden = false;
  setTimeout(() => { el.hidden = true; }, 3200);
}
function openSheet(kind, trigger) {
  const dialog = document.getElementById("sheet");
  if (!dialog) return;
  let body = "";
  const title = t("ui." + kind);
  if (kind === "settings") {
    body = `${editProfileLink("action-row")}${appearancePicker()}${languagePicker()}
      <div class="sheet-row"><span>${t("ui.console")}</span><strong dir="ltr">PlayStation 5${state.summary.console?.fw ? " · " + h(state.summary.console.fw) : ""}</strong></div>
      ${isDemo ? "" : '<a class="action-row" href="#/connect">' + icon("games",19) + t("member.connect_title") + '</a>'}
      <button class="action-row" data-action="refresh">${icon("sync",19)}${t("ui.refresh")}</button>${isDemo ? '<p class="muted">'+t("ui.demo")+'</p>' : `<button class="action-row" data-action="logout">${icon("exit",19)}${t("ui.logout")}</button>`}`;
  } else if (kind === "profile") {
    body = profilePanel() + editProfileLink("action-row") + `<a class="action-row" href="#/profile">${icon("user",19)}${h(t("ui.profile"))}${icon("right",14)}</a>` + (isDemo ? "" : '<a class="action-row" href="#/connect">' + icon("sync",19) + t("member.connect_title") + '</a>');
  } else {
    body = `<dl class="activity-list">${[["ui.lastSync",state.summary.lastSyncAt],["ui.gameData",state.summary.lastMetaSyncAt]].map(([k,v])=>`<div><dt>${t(k)}</dt><dd>${v ? h(stamp(v)) : t("ui.neverSynced")}</dd></div>`).join("")}</dl>
      <button class="action-row" data-action="refresh">${icon("sync",19)}${t("ui.refresh")}</button>`;
  }
  dialog.dataset.sheet = kind;
  dialog.innerHTML = `<div class="sheet-grabber" aria-hidden="true"></div><div class="sheet-head"><h2 id="sheet-title">${h(title)}</h2>${buttonIcon("close",t("ui.close"),"close")}</div>${body}`;
  dialog.addEventListener("close", () => trigger?.isConnected && trigger.focus(), { once:true });
  dialog.showModal();
}
async function refresh() {
  if (state.fetching) return;
  const session = state.sessionVersion;
  state.fetching = true;
  const dialog = document.getElementById("sheet");
  if (dialog?.open) dialog.close();
  try {
    const [updated] = await Promise.all([isDemo ? null : get("./api/auth/me"), loadOverview()]);
    if (session !== state.sessionVersion) return;
    if (updated) state.account = updated.account;
    state.catalog.loadedKey = ""; state.catalogDetails.clear();
    render();
    showNotice(t("ui.refreshed"));
  } catch (e) {
    if (session !== state.sessionVersion) return;
    if (e.status === 401) { clearPrivateState(); state.phase="login"; render(); }
    else showNotice(t("ui.refreshError"));
  } finally { state.fetching = false; }
}
let stopConnectionCamera, disposeFriends, disposeProfileEditor, disposeAuth;
let profileSavedNotice = false;
function releaseCamera() { stopConnectionCamera?.(); }
window.addEventListener("pagehide", releaseCamera);
document.addEventListener("visibilitychange", () => { if (document.hidden) releaseCamera(); });
async function render(editorDraft) {
  releaseCamera();
  stopConnectionCamera = null;
  disposeAuth?.();
  disposeAuth = null;
  disposeFriends?.();
  disposeFriends = null;
  disposeProfileEditor?.();
  disposeProfileEditor = null;
  const version = ++state.renderVersion;
  const r = route();
  if (r.page === "owner") {
    history.replaceState(null, "", "#/login" + (r.code ? "/" + r.code : ""));
    r.page = "login";
  }
  if (state.phase === "login") {
    const mode = r.page === "register" ? "register" : "login";
    disposeAuth = mountAuth(appEl, {mode, pendingCode: r.code || "", authUnavailable: state.authUnavailable, onAuthenticated: async result => {
      const next = r.code ? "#/connect/" + r.code : (result?.created || mode === "register") ? "#/connect" :
        r.page === "login" ? "#/play" : location.hash || "#/play";
      history.replaceState(null, "", next);
      accountEvents?.postMessage("changed");
      await bootstrap();
    }});
    return;
  }
  if (state.phase === "loading") { appEl.innerHTML = loading(t("ui.loadingProfile")); return; }
  if (state.phase !== "ready") {
    appEl.innerHTML = `<main class="status-view">${brandLogo(48)}<h1>${t("ui.loadError")}</h1><button class="primary-button" data-action="retry">${t("ui.retry")}</button>${languagePicker()}</main>`;
    return;
  }
  if (["login","register"].includes(r.page)) {
    history.replaceState(null, "", r.code ? "#/connect/" + r.code : "#/play");
    return render();
  }
  if (r.page === "profile-edit") {
    const parent = `<a class="back-link" href="#/profile">${icon("back",18)}${h(t("ui.profile"))}</a>`;
    appEl.innerHTML = shell("profile", `<div class="profile-edit-page">${parent}<div class="page-heading"><h1>${h(t("profile.edit"))}</h1></div><div id="profile-editor"></div></div>`);
    const editor = document.getElementById("profile-editor");
    if (!editorDraft) {
      editor.innerHTML = loading(t("ui.loadingProfile"));
      try {
        const {account} = await get("./api/auth/me");
        if (version !== state.renderVersion) return;
        if (account.loginId !== state.account.loginId) return bootstrap();
        state.account = account;
      } catch (error) {
        if (version !== state.renderVersion) return;
        if (error.status === 401) return bootstrap();
        editor.innerHTML = empty("user", t("ui.loadError"), "", retryDetail());
        return;
      }
    }
    disposeProfileEditor = mountProfileEditor(editor, {
      name: player(), avatarMarkup: avatar(true), revision: editorDraft?.revision ?? state.account.profileRevision ?? "", draft: editorDraft,
      onSaved(account) {
        if (version !== state.renderVersion || account.loginId !== state.account?.loginId) return;
        state.account = account;
        profileSavedNotice = true;
        accountEvents?.postMessage("profile-updated");
        location.hash = "#/profile";
      },
    });
    return;
  }
  if (r.page === "friends") {
    state.socialPreview = null;
    const back = psTheme() ? "" : '<a class="back-link" href="#/play">' + icon("back",18) + t("ui.play") + '</a>';
    if (isDemo) {
      appEl.innerHTML = shell("friends", `<div class="page-heading"><h1>${h(t("discover.social"))}</h1></div>${empty("friends",t("friends.title"),"",`<a class="primary-button" href="./#/login">${h(t("member.login_submit"))}</a>`)}`);
      return;
    }
    appEl.innerHTML = shell("friends", back + '<div id="friends"></div>');
    disposeFriends = mountFriends(document.getElementById("friends"), {account:state.account, onUnauthorized() {
      if (version !== state.renderVersion) return;
      clearPrivateState(); state.phase = "login"; render();
    }});
    return;
  }
  if (r.page === "connect" && !isDemo) {
    appEl.innerHTML = shell("play", '<a class="back-link" href="#/play">' + icon("back",18) + t("ui.play") + '</a><div id="connection"></div>');
    stopConnectionCamera = mountConnect(document.getElementById("connection"), {account: {...state.account, displayName: player()}, code: r.code, lastSyncAt: state.summary?.lastSyncAt, onImported: async (_data, section = "play") => {
      const session = state.sessionVersion;
      await loadOverview();
      if (session !== state.sessionVersion) return;
      location.hash = "#/" + section;
    }});
    return;
  }
  if (["recap","timeline"].includes(r.page) && !isDemo) {
    const section = r.page === "timeline" ? "trophies" : "stats";
    const back = '<a class="back-link" href="#/' + section + '">' + icon("back",18) + t(sections[section]) + '</a>';
    appEl.innerHTML = shell(section, back + '<div id="player-activity">' + loading(t("ui.loadingActivity")) + '</div>');
    try {
      const result = state.activity || await get(viewUrl("activity"));
      if (version !== state.renderVersion) return;
      state.activity = result;
      mountActivity(document.getElementById("player-activity"), result, {mode: r.page, gameHref: id => gameLink({titleId: id}, "trophies")});
    } catch (err) {
      if (version !== state.renderVersion) return;
      if (err.status === 401) { clearPrivateState(); state.phase = "login"; render(); return; }
      appEl.innerHTML = shell(section, back + empty("sync", t("ui.activityError"), "", retryDetail()));
    }
    return;
  }
  if (r.page === "catalog" || r.page === "catalog-detail") {
    if (isDemo) { appEl.innerHTML = shell("trophies",empty("trophies",t("ui.catalogLogin"))); return; }
    if (r.page === "catalog") {
      appEl.innerHTML = shell("trophies",catalogPage());
      drawCatalogResults();
      await loadCatalog();
      return;
    }
    const back = '<a class="back-link" href="#/catalog">'+icon("back",18)+t("ui.catalog")+'</a>';
    if (!/^NPWR\d{5}_\d{2}$/.test(r.npwr)) { appEl.innerHTML = shell("trophies",back + empty("search",t("ui.invalidSet"))); return; }
    appEl.innerHTML = shell("trophies",loading(t("ui.loadingTrophies")));
    try {
      const detail = await loadCatalogDetail(r.npwr);
      if (version === state.renderVersion) appEl.innerHTML = shell("trophies",catalogDetailPage(detail));
    } catch (err) {
      if (version !== state.renderVersion) return;
      if (err.status === 401) { clearPrivateState(); state.phase = "login"; render(); return; }
      const message = t(err.status === 404 ? "ui.unknownSet" : "ui.trophiesError");
      appEl.innerHTML = shell("trophies",back + empty("trophies",message,"",err.status === 404 ? "" : retryDetail()));
    }
    return;
  }
  if (r.page === "game") {
    const game = state.library.byId.get(r.id);
    const tab = r.tab;
    const nav = !psTheme() && (game?.trophyOnly || tab === "trophies") ? "trophies" : "games";
    const missing = () => empty("games", t("ui.missingGame"), "", '<a class="primary-button" href="#/games">'+t("ui.games")+'</a>');
    if (!game) { appEl.innerHTML = shell(nav, missing()); return; }
    let d = state.details.get(r.id);
    if (!d) {
      appEl.innerHTML = shell(nav, loading(t("ui.loadingGame")));
      try {
        d = await get(viewUrl("game/" + encodeURIComponent(r.id)));
        if (version !== state.renderVersion) return;
        state.details.set(r.id,d);
      } catch (err) {
        if (version !== state.renderVersion) return;
        if (err.status === 401) { clearPrivateState(); state.phase = "login"; render(); return; }
        appEl.innerHTML = shell(nav,err.status === 404 ? missing() : empty("sync",t("ui.gameError"),"",retryDetail()));
        return;
      }
    }
    appEl.innerHTML = shell(nav, detailPage(d,game,tab), game.name, "page-enter-push");
    return;
  }
  const pages = { play:playPage, games:gamesPage, trophies:trophiesPage, stats:statsPage, search:searchPage, profile:profilePage, store:storePage, news:newsPage };
  const routeKey = `${r.page}`;
  const enterAnim = state.lastRouteKey && state.lastRouteKey !== routeKey ? "page-enter-tab" : "";
  state.lastRouteKey = routeKey;
  appEl.innerHTML = Object.hasOwn(pages, r.page) ? shell(r.page, pages[r.page](), "", enterAnim) : shell("play", playPage(), "", enterAnim);
  if (r.page === "profile" && profileSavedNotice) {
    profileSavedNotice = false;
    showNotice(t("profile.saved"));
  }
  if (psTheme() && (r.page === "play" || r.page === "news")) hydrateNews(appEl);
  if (psTheme() && r.page === "play" && !isDemo) showFriendPreview();
  if (r.page === "search" && state.searchScope === "catalog" && !isDemo) {
    drawCatalogResults();
    await loadCatalog();
  }
}

appEl.addEventListener("click", async e => {
  if (e.target.matches("dialog")) {
    const rect = e.target.getBoundingClientRect();
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) e.target.close();
  }
  const el = e.target.closest("button");
  if (!el) return;
  const action = el.dataset.action;
  if (el.dataset.awardReveal !== undefined) {
    const id = Number(el.dataset.awardReveal);
    const game = state.details.get(route().id);
    const trophy = game?.trophies?.list?.find(t=>t.id===id);
    if (trophy?.hidden && !trophy.earned) {
      if (state.revealedAwards.has(id)) state.revealedAwards.delete(id); else state.revealedAwards.add(id);
      el.closest(".trophy-entry").outerHTML = trophyEntry(trophy,game.npwr);
      document.querySelector('[data-award-reveal="'+id+'"]')?.focus({preventScroll:true});
    }
    return;
  }
  if (el.dataset.reveal !== undefined) {
    const npwr = route().npwr, data = state.catalogDetails.get(locale() + ":" + npwr)?.data;
    const row = data?.rows.find(item => item.id === Number(el.dataset.reveal));
    if (row) {
      el.closest(".catalog-row").outerHTML = referenceRow(row,npwr,true);
      document.querySelector(`.catalog-row[data-id="${row.id}"] strong`)?.focus({preventScroll:true});
    }
    return;
  }
  if (el.dataset.catalogPlatform) { state.catalog.platform = el.dataset.catalogPlatform; state.catalog.page = 1; loadCatalog(); return; }
  if (el.dataset.catalogPage) {
    state.catalog.page += el.dataset.catalogPage === "next" ? 1 : -1;
    window.scrollTo(0,0); loadCatalog(); return;
  }
  if (el.dataset.searchScope) {
    const scope = el.dataset.searchScope === "catalog" ? "catalog" : "mine";
    if (state.searchScope !== scope) {
      state.searchScope = scope;
      if (scope === "catalog") {
        state.catalog.query = state.query;
        state.catalog.page = 1;
      } else {
        state.query = state.catalog.query;
      }
      render();
      document.querySelector(`[data-search-scope="${scope}"]`)?.focus({preventScroll:true});
    }
    return;
  }
  if (action === "clear-search" || action === "cancel-search") {
    const inp = document.getElementById("game-search");
    state.query = "";
    state.catalog.query = "";
    state.catalog.page = 1;
    if (inp) inp.value = "";
    const clearBtn = document.querySelector(".search-clear");
    if (clearBtn) clearBtn.hidden = true;
    if (action === "cancel-search") {
      state.searchFocused = false;
      inp?.blur();
      document.querySelector(".search-row")?.classList.remove("focused");
    } else {
      inp?.focus({preventScroll:true});
    }
    if (state.searchScope === "catalog" && !isDemo) loadCatalog();
    else {
      const box = document.getElementById("search-results");
      if (box) box.innerHTML = searchResults();
    }
    return;
  }
  if (action === "catalog-retry") { loadCatalog(true); return; }
  if (["settings","profile","activity"].includes(action)) openSheet(action,el);
  else if (action === "close") el.closest("dialog")?.close();
  else if (action === "refresh") await refresh();
  else if (action === "retry") await bootstrap();
  else if (action === "retry-detail") render();
  else if (action === "logout" || action === "switch-pair-account") {
    el.disabled = true;
    const pending = action === "switch-pair-account" ? route().code : "";
    try {
      const res = await fetch("./api/auth/logout", { method:"POST", credentials:"same-origin" });
      if (!res.ok && res.status !== 401) throw new Error();
      clearPrivateState(); history.replaceState(null, "", pending ? "#/login/" + pending : "#/login"); state.phase="login"; render();
      accountEvents?.postMessage("changed");
    } catch { el.disabled=false; el.textContent=t("ui.logoutError"); }
  } else if (el.dataset.platform || el.dataset.filter) {
    if (el.dataset.platform) state.platform=el.dataset.platform;
    else state.trophyFilter=el.dataset.filter;
    render();
    document.querySelector(el.dataset.platform ? "[data-platform][aria-pressed=true]" : "[data-filter][aria-pressed=true]")?.focus({preventScroll:true});
  }
});
async function changeInterfaceLanguage(choice, persist) {
  try {
    if (!await setLanguage(choice, persist)) return;
  } catch {
    const picker = appEl.querySelector("[data-language]");
    if (picker) picker.value = locale();
    const status = appEl.querySelector("[data-language-status]");
    if (status) { status.hidden = false; status.textContent = t("ui.languageError"); }
    return;
  }
  // Keep in-progress input on the same screen only. Nothing from a form goes into storage.
  const session = state.sessionVersion, hash = location.hash, language = locale();
  const sheet = appEl.querySelector("dialog[open]")?.dataset.sheet;
  const auth = appEl.querySelector(".member-form");
  const authError = auth?.querySelector("[role=alert]")?.dataset.message;
  const month = appEl.querySelector("[data-activity-month]")?.value;
  const pairCode = appEl.querySelector("input[name=code]")?.value;
  const selectedFiles = appEl.querySelector("input[type=file]")?.files;
  const editorDraft = disposeProfileEditor?.draft();
  state.details.clear();
  state.activity = null;
  await render(editorDraft);
  if (session !== state.sessionVersion || hash !== location.hash || locale() !== language) return;
  const next = appEl.querySelector(".member-form");
  if (next && auth) {
    if (next.elements.identity) next.elements.identity.value = auth.elements.identity.value;
    next.elements.password.value = auth.elements.password.value;
    if (authError) {
      const display = next.querySelector("[role=alert]");
      display.textContent = t(authError);
      display.dataset.message = authError;
      display.dataset.kind = "error";
    }
  }
  const codeField = appEl.querySelector("input[name=code]");
  if (codeField && pairCode) codeField.value = pairCode;
  const fileField = appEl.querySelector("input[type=file]");
  if (fileField && selectedFiles?.length) {
    fileField.files = selectedFiles;
    fileField.dispatchEvent(new Event("change"));
  }
  const monthSelect = appEl.querySelector("[data-activity-month]");
  if (monthSelect && month && monthSelect.value !== month && Array.from(monthSelect.options).some(item => item.value === month)) {
    monthSelect.value = month;
    monthSelect.dispatchEvent(new Event("change"));
  }
  if (sheet && appEl.querySelector("dialog:not([open])")) openSheet(sheet, appEl.querySelector('[data-action="'+sheet+'"]'));
  if (sheet === "settings" || next) appEl.querySelector("[data-language]")?.focus({preventScroll:true});
}
window.addEventListener("storage", event => {
  if (event.key === languageStorageKey || event.key === null) changeInterfaceLanguage(event.newValue || "en", false);
});
window.addEventListener("psstats:appearance", async () => {
  if (state.phase !== "ready") return;
  const settingsOpen = appEl.querySelector('dialog[open]')?.dataset.sheet === "settings";
  await render(disposeProfileEditor?.draft());
  if (settingsOpen && appEl.querySelector("dialog:not([open])")) {
    openSheet("settings", appEl.querySelector('[data-action="settings"]'));
    appEl.querySelector("[data-appearance]:checked")?.focus({preventScroll:true});
  }
});
appEl.addEventListener("change", e => {
  if (e.target.matches("[data-language]")) {
    changeInterfaceLanguage(e.target.value, true);
  } else if (e.target.id === "sort-awards") {
    state.awardSort=e.target.value; render(); document.getElementById("sort-awards")?.focus({preventScroll:true});
  } else if (e.target.id === "sort-games") {
    state.sort=e.target.value; render(); document.getElementById("sort-games")?.focus({preventScroll:true});
  }
});
let composingCatalog = false, catalogSearchTimer;
function updateSearchInputState(target) {
  const clearBtn = document.querySelector(".search-clear");
  if (clearBtn) clearBtn.hidden = !target.value;
  if (state.searchScope === "catalog" && !isDemo) {
    state.catalog.query = target.value;
    state.catalog.page = 1;
    if (!composingCatalog) {
      clearTimeout(catalogSearchTimer);
      catalogSearchTimer = setTimeout(() => loadCatalog(), 320);
    }
  } else {
    state.query = target.value;
    const box = document.getElementById("search-results");
    if (box) box.innerHTML = searchResults();
  }
}
appEl.addEventListener("focusin", e => {
  if (e.target.id === "game-search") {
    state.searchFocused = true;
    e.target.closest(".search-row")?.classList.add("focused");
  }
});
appEl.addEventListener("compositionstart", e => {
  if (e.target.id === "catalog-search" || (e.target.id === "game-search" && state.searchScope === "catalog")) composingCatalog = true;
});
appEl.addEventListener("compositionend", e => {
  if (e.target.id === "catalog-search") { composingCatalog = false; state.catalog.query = e.target.value; state.catalog.page = 1; loadCatalog(); }
  else if (e.target.id === "game-search" && state.searchScope === "catalog") { composingCatalog = false; state.catalog.query = e.target.value; state.catalog.page = 1; loadCatalog(); }
});
appEl.addEventListener("input", e => {
  if (e.target.id === "game-search") updateSearchInputState(e.target);
  if (e.target.id === "catalog-search" && !composingCatalog) { state.catalog.query = e.target.value; state.catalog.page = 1; clearTimeout(catalogSearchTimer); catalogSearchTimer = setTimeout(() => loadCatalog(), 320); }
});
window.addEventListener("scroll", syncAppBarScroll, { passive:true });
window.addEventListener("hashchange", async () => {
  const opened = location.hash;
  state.trophyFilter="all"; state.revealedAwards.clear(); window.scrollTo(0,0); await render();
  if (location.hash !== opened || document.activeElement?.closest("input,button,select")) return;
  if (state.phase === "ready") document.getElementById(route().page === "search" ? "game-search" : "main")?.focus({preventScroll:true});
});
let pullY = null;
window.addEventListener("touchstart", e => {
  pullY = window.scrollY === 0 && e.touches.length === 1 && !e.target.closest?.(".profile-editor") && !document.querySelector("dialog[open]") ? e.touches[0].clientY : null;
}, { passive:true });
window.addEventListener("touchend", e => {
  if (pullY !== null && window.scrollY === 0 && e.changedTouches.length === 1 && e.changedTouches[0].clientY - pullY > 100 && state.phase === "ready") refresh();
  pullY = null;
}, { passive:true });
if ("serviceWorker" in navigator && !isDemo) navigator.serviceWorker.register("./sw.js", { updateViaCache:"none" }).catch(()=>{});
initLanguage().then(bootstrap).catch(() => {
  appEl.innerHTML = '<main class="status-view"><p>Couldn’t load the app.</p><button type="button" class="primary-button">Try again</button></main>';
  appEl.querySelector("button").onclick = () => location.reload();
});
