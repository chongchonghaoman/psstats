import { t, formatDate } from "./i18n.js?v=profile-1";
import { icon } from "./icons.js?v=psapp-5";

const escape = value => String(value ?? "").replace(/[&<>"']/g, ch =>
  ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));
const store = "https://store.playstation.com";
const blog = "https://blog.playstation.com";
const plus = "https://www.playstation.com/ps-plus/";
const external = 'target="_blank" rel="noopener noreferrer"';
const games = [
  ["astro","ASTRO BOT","en-us","UP9000-PPSA21564_00-0000000000000000"],
  ["ratchet","Ratchet & Clank: Rift Apart","en-us","UP9000-PPSA01473_00-RATCHETCLANKRIFT"],
  ["split","Split Fiction","en-us","UP0006-PPSA08560_00-SPLITSTANDARDED0"],
  ["bond","007 First Light","en-gb","EP3969-PPSA11386_00-007FIRSTLIGHT000"],
  ["detroit","Detroit: Become Human","en-us","UP9000-CUSA08344_00-DETROIT000000001"]
];
const product = ([,,region,id]) => `${store}/${region}/product/${id}`;
const categories = [
  ["discover.latest","#/store"], ["discover.collections",store+"/en-us/pages/collections"],
  ["discover.deals",store+"/en-us/pages/deals"], ["discover.hardware","https://www.playstation.com/ps5/"],
  ["discover.subscriptions",plus]
];
export function storePage() {
  const rail = categories.map(([key,href],i) => `<a href="${href}" ${i ? external : 'aria-current="page"'}>${escape(t(key))}</a>`).join("");
  const picks = games.map(game => `<a href="${product(game)}" ${external}><img src="./icons/games/${game[0]}.webp" alt="" loading="lazy"><span>${escape(game[1])}</span></a>`).join("");
  return `<section class="ps-store"><header class="ps-store-head"><h1><img src="./icons/psapp/store-wordmark.png" alt="PlayStation Store"></h1>
    <a class="ps-store-action" href="${plus}" ${external} aria-label="PlayStation Plus" title="PlayStation Plus"><img src="./icons/psapp/plus.png" alt=""></a>
    <a class="ps-store-action" href="https://library.playstation.com/wishlist" ${external} aria-label="${escape(t("discover.wishlist"))}" title="${escape(t("discover.wishlist"))}">${icon("heart",19)}</a>
    <a class="ps-store-action" href="${store}/" ${external} aria-label="${escape(t("discover.openStore"))}" title="${escape(t("discover.openStore"))}">${icon("menu",24)}</a></header>
    <nav class="ps-category-rail" aria-label="${escape(t("discover.categories"))}">${rail}</nav>
    <article class="ps-store-feature"><a href="${product(games[0])}" ${external}><img src="./icons/games/astro-wide.webp" alt="ASTRO BOT"></a>
    <h2>ASTRO BOT</h2><p>Sony Interactive Entertainment</p><a class="primary-button" href="${product(games[0])}" ${external}>${escape(t("discover.explore"))}</a></article>
    <section class="ps-picks"><h2>${escape(t("discover.picks"))}</h2><div class="ps-pick-rail">${picks}</div></section></section>`;
}

// Publisher articles bundled with the shell keep offline pages readable.
// The live feed replaces them as soon as the official Blog responds.
const articles = [
  {title:"Players’ Choice: Vote for November’s best new game", date:"2026-12-01T16:00:21Z", image:"./icons/psapp/news-1.webp",
    href:blog+"/2026/12/01/players-choice-vote-for-novembers-best-new-game-2/"},
  {title:"RuneScape: Dragonwilds’ Timeless Treasures Collector’s Pack, 1.1 Update launch Dec 8", date:"2026-12-01T15:30:47Z", image:"./icons/psapp/news-2.webp",
    href:blog+"/2026/12/01/runescape-dragonwilds-timeless-treasures-collectors-pack-1-1-update-launch-dec-8/"}
];
function articleCards(items) {
  return items.map(item => `<a class="ps-news-card" href="${escape(item.href)}" ${external}>
    <span class="ps-publisher"><b aria-hidden="true">${icon("ps",21)}</b><span>PlayStation<time datetime="${escape(item.date)}">${escape(formatDate(item.date))}</time></span></span>
    ${item.image ? `<img src="${escape(item.image)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ""}<strong dir="auto">${escape(item.title)}</strong></a>`).join("");
}
export function newsSection() {
  return `<section class="ps-news"><div class="section-heading"><h2>${escape(t("discover.latestNews"))}</h2><a class="text-link" href="#/news">${escape(t("discover.viewAll"))}${icon("right",13)}</a></div>
    <div class="ps-news-rail" data-ps-news>${articleCards(articles)}</div></section>`;
}
export function newsPage() {
  return `<section class="ps-news-page"><div class="page-heading"><h1>${escape(t("discover.news"))}</h1></div>
    <div class="ps-news-tools"><nav class="ps-news-filters" aria-label="${escape(t("discover.news"))}"><a href="#/news" aria-current="page">${escape(t("discover.officialNews"))}</a><a href="${blog}/" ${external}>PS Blog</a></nav>
    <details class="ps-news-platforms"><summary class="ps-circle-action" aria-label="${escape(t("games.platformFilter"))}" title="${escape(t("games.platformFilter"))}">${icon("sliders",18)}</summary>
    <div><a href="${blog}/category/ps5/" ${external}>PS5</a><a href="${blog}/category/ps4/" ${external}>PS4</a></div></details></div>
    <div class="ps-news-list" data-ps-news>${articleCards(articles)}</div></section>`;
}
let pendingFeed, loadedAt = 0;
function publicUrl(raw, image = false) {
  try {
    const u = new URL(raw);
    const allowed = u.hostname === "blog.playstation.com" || (image && u.hostname === "live.staticflickr.com");
    return allowed && u.protocol === "https:" && !u.username && !u.password ? u.href : "";
  } catch { return ""; }
}
function blogArticle(post) {
  const href = publicUrl(post.link);
  const date = post.date_gmt + "Z";
  if (!href || !post.title?.rendered || !Number.isFinite(Date.parse(date))) return null;
  const title = document.createElement("template");
  title.innerHTML = post.title.rendered;
  const media = post._embedded?.["wp:featuredmedia"]?.[0];
  const cached = articles.find(article => article.href === href);
  const image = cached?.image || publicUrl(media?.media_details?.sizes?.medium_large?.source_url || media?.source_url, true);
  return {title:title.content.textContent.trim(), href, image, date};
}
async function latestArticles() {
  if (pendingFeed && Date.now() - loadedAt < 300000) return pendingFeed;
  loadedAt = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7500);
  pendingFeed = fetch(blog+"/wp-json/wp/v2/posts?per_page=4&_embed=wp:featuredmedia",
    {credentials:"omit", referrerPolicy:"no-referrer", signal:controller.signal})
    .then(async response => {
      if (!response.ok) return [];
      const data = await response.json();
      return Array.isArray(data) ? data.map(blogArticle).filter(Boolean) : [];
    }).catch(() => []).finally(() => clearTimeout(timeout));
  return pendingFeed;
}
export async function hydrateNews(root) {
  const list = root.querySelector("[data-ps-news]");
  if (!list || document.documentElement.dataset.theme !== "playstation") return;
  const items = await latestArticles();
  if (list.isConnected && items.length) list.innerHTML = articleCards(items);
}
