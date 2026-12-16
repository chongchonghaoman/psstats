// The public build injects the release fingerprint and its static entry dependencies.
const ASSET_ROOT = "/assets/__RELEASE__/";
const CACHE_NAME = "ps5stats-shell-" + ASSET_ROOT.split("/")[2];
const SHELL_ASSETS = /* build:entry-assets */ [];
const documents = new Set(["/", "/index.html", "/about.html", "/terms.html", "/privacy.html", "/console.html"]);

function publicResponse(response) {
  return response.status === 200 && !response.redirected &&
    !/private|no-store/i.test(response.headers.get("Cache-Control") || "") &&
    !/cookie|authorization|\*/i.test(response.headers.get("Vary") || "");
}

function publicPage(path) {
  // Cache the neutral public document even when a signed-in member installs.
  return fetch(path === "/" ? "/shell.html" : path, {credentials: "omit", cache: "no-cache"});
}

async function matchesRelease(response) {
  return publicResponse(response) && response.headers.get("Content-Type")?.includes("text/html") &&
    (await response.clone().text()).includes(ASSET_ROOT);
}

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const html = await publicPage("/");
    if (!await matchesRelease(html)) throw Error("Shell and worker are from different builds");
    // Reuse the immutable files already fetched by this page.
    await cache.addAll(SHELL_ASSETS.map(path => new Request(path, {cache: "force-cache"})));
    await cache.put("/", html);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await self.clients.claim();
    // A claimed tab may still be running the previous document until it resumes.
    const previous = keys.filter(key => key.startsWith("ps5stats-shell-") && key !== CACHE_NAME);
    await Promise.all(previous.slice(0, -1).map(key => caches.delete(key)));
  })());
});

// Adopt assets the first (uncontrolled) page used. A cache miss must not start a download.
self.addEventListener("message", event => {
  if (event.data?.type === "get-shell-release") {
    event.source?.postMessage({type: "shell-release", root: ASSET_ROOT});
    return;
  }
  if (event.data?.type !== "remember-loaded" || !Array.isArray(event.data.urls)) return;
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    for (const value of event.data.urls.slice(0, 64)) {
      const url = new URL(value, self.location.origin);
      if (url.origin !== self.location.origin || !url.pathname.startsWith(ASSET_ROOT) || await cache.match(url)) continue;
      const response = await fetch(url, {cache: "only-if-cached", mode: "same-origin"}).catch(() => null);
      if (response && publicResponse(response)) await cache.put(url, response);
    }
  })());
});

self.addEventListener("fetch", event => {
  const req = event.request, url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin || req.cache === "no-store" ||
      req.headers.has("authorization") || req.headers.has("range")) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/downloads/") || url.pathname.startsWith("/dev/")) return;

  if (req.mode === "navigate") {
    if (url.search || !documents.has(url.pathname)) return;
    const path = url.pathname === "/index.html" ? "/" : url.pathname;
    // HTML contributes to the worker fingerprint. A matching installed
    // document is immutable for this worker; registration handles upgrades.
    event.respondWith((async () => {
      const cached = await caches.match(path, {cacheName: CACHE_NAME});
      if (cached) return cached;
      const response = await publicPage(path);
      const copy = response.clone();
      event.waitUntil((async () => {
        if (await matchesRelease(copy)) await (await caches.open(CACHE_NAME)).put(path, copy);
      })().catch(() => {}));
      return response;
    })());
    return;
  }
  if (!url.pathname.startsWith(ASSET_ROOT)) {
    const previous = /^\/assets\/([0-9a-f]{16})\//.exec(url.pathname);
    if (previous) event.respondWith(caches.match(req, {cacheName: "ps5stats-shell-" + previous[1]})
      .then(cached => cached || fetch(req)));
    return;
  }
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(req);
    if (cached) return cached;
    const response = await fetch(req);
    if (publicResponse(response)) event.waitUntil(cache.put(req, response.clone()).catch(() => {}));
    return response;
  })());
});
