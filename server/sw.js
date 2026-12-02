const CACHE_NAME = "ps5stats-shell-gsap-1";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./appearance.js?v=psapp-5",
  "./about.html",
  "./privacy.html",
  "./terms.html",
  "./public-info.css?v=psapp-5",
  "./app.js?v=gsap-1",
  "./profile-editor.js?v=profile-1",
  "./profile-editor.css?v=profile-1",
  "./profile-avatar.js?v=profile-1",
  "./ps-app.css?v=psapp-6",
  "./ps-discover.js?v=profile-1",
  "./ps-discover.css?v=psapp-5",
  ...["symbols.svg","platinum.svg","gold.svg","silver.svg","bronze.svg","ps5.png","plus.png","store-wordmark.png","news-1.webp","news-2.webp"]
    .map(file => "./icons/psapp/" + file),
  ...["astro","ratchet","bond","split","detroit"].flatMap(game => ["", "-wide"].map(suffix => "./icons/games/" + game + suffix + ".webp")),
  ...["recent.webp","trophies.webp","psapp.webp","dark.webp"].map(file => "./branding/showcase/" + file),
  "./app.css?v=psapp-6",
  "./member-ui.js?v=gsap-1",
  "./friends-ui.js?v=profile-1",
  "./friends.css?v=psapp-5",
  "./pair-scanner.js?v=psapp-5",
  "./console.html",
  "./console.css?v=psapp-5",
  "./console-display.js?v=profile-1",
  "./vendor/qrcode.js",
  "./vendor/gsap/gsap.min.js",
  "./vendor/gsap/ScrollTrigger.min.js",
  "./vendor/gsap/DrawSVGPlugin.min.js",
  "./activity-ui.js?v=profile-1",
  "./member.css?v=gsap-1",
  "./activity.css?v=psapp-5",
  "./icons.js?v=psapp-5",
  "./i18n.js?v=gsap-1",
  ...["en","es","pt-BR","zh-CN","ru","ar","tr","id","fr","de","it","fa"].map(code => "./locales/" + code + ".json?v=gsap-1"),
  "./library.js",
  "./manifest.webmanifest",
  "./icons/icon-32.png?v=blue-logo-1",
  "./icons/icon-180.png?v=blue-logo-1",
  "./icons/icon-192.png?v=blue-logo-1",
  "./icons/icon-512.png?v=blue-logo-1"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS.map(asset => new Request(asset, {cache: "reload"}))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k.startsWith("ps5stats-shell-") && k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/dev/") || url.pathname.startsWith("/downloads/")) return;

  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req, {cache: "no-cache"}).catch(() => caches.match(req).then((cached) => cached || caches.match("./index.html")))
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) {
        return cached;
      }
      return fetch(req);
    })
  );
});
