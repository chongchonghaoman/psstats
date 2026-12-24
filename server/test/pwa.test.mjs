import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { middleware } from "../middleware.js";
import { cup, trophyGrades } from "../icons.js";
import { languages, direction, languageStorageKey, initLanguage, setLanguage, t, duration, stamp, percent, fmtNumber } from "../i18n.js";

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("edge first-screen selection preserves subresources under a prefix matcher", () => {
  function route(path, cookie = "", site = "same-origin") {
    return middleware({request:new Request("https://example.test" + path, {headers:{Cookie:cookie,"Sec-Fetch-Site":site}}),
      next:()=>"pass", rewrite:target=>target});
  }
  for (const path of ["/assets/hash/app.js", "/assets/hash/app.css", "/sw.js", "/shell.html", "/api/auth/me"]) {
    assert.equal(route(path), "pass", path);
  }
  assert.equal(route("/"), "/first-visit.html");
  assert.equal(route("/", "ps5s=session"), "pass");
  assert.equal(route("/", "", "cross-site"), "pass");
  assert.equal(route("/shell-guest").headers.get("Vary"), "Cookie");
  assert.equal(route("/shell-guest", "ps5s=session").headers.get("X-PSStats-Guest"), "0");
  const guest = route("/shell-guest?v=2");
  assert.equal(guest.status, 200);
  assert.equal(guest.headers.get("Vary"), "Cookie");
  assert.equal(guest.headers.get("X-PSStats-Guest"), "1");
  const member = route("/shell-guest?v=2", "ps5s=session");
  assert.equal(member.headers.get("X-PSStats-Guest"), "0");
  assert.equal(member.headers.get("Cache-Control"), "private, no-store");
});

test("PWA static files, manifest, sw.js, and PNG icons are valid", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(SERVER_DIR, "manifest.webmanifest"), "utf8"));
  assert.equal(manifest.name, "PSStats");
  assert.equal(manifest.short_name, manifest.name);
  assert.equal(manifest.lang, "en");
  assert.equal(manifest.theme_color, "#0b0c0e");

  const swText = fs.readFileSync(path.join(SERVER_DIR, "sw.js"), "utf8");
  assert.ok(swText.includes('"/api/"'));
  assert.ok(swText.includes('"/dev/"'));

  const indexHtml = fs.readFileSync(path.join(SERVER_DIR, "index.html"), "utf8");
  assert.ok(indexHtml.includes("manifest.webmanifest"));
  assert.ok(indexHtml.includes(`<title>${manifest.name}</title>`));
  assert.ok(indexHtml.includes(`name="apple-mobile-web-app-title" content="${manifest.name}"`));
  assert.ok(indexHtml.includes("app.js"));
  assert.ok(indexHtml.includes("app.css"));

  const appJs = fs.readFileSync(path.join(SERVER_DIR, "app.js"), "utf8");
  assert.ok(appJs.includes('get("demo") === "1"'));
  assert.ok(appJs.includes('t("ui.hiddenTrophy")'));
  assert.match(appJs, /<label class="search-box">[\s\S]*?<\/label>/);
  assert.match(indexHtml, /<html lang="en" dir="ltr"/);

  for (const size of [32, 180, 192, 512]) {
    const png = fs.readFileSync(path.join(SERVER_DIR, "icons", `icon-${size}.png`));
    assert.deepEqual(png.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
  }
});

test("all four trophy grades render scalable artwork", () => {
  assert.deepEqual(trophyGrades, ["platinum", "gold", "silver", "bronze"]);
  for (const grade of trophyGrades) {
    const src = `./icons/psapp/${grade}.svg`;
    for (const size of [20, 30]) {
      const markup = cup(grade, size);
      assert.ok(markup.includes(`src="${src}"`));
      assert.ok(markup.includes(`width="${size}" height="${size}"`));
    }
    const artwork = fs.readFileSync(path.join(SERVER_DIR, src), "utf8");
    assert.match(artwork, /<svg\b[^>]*\bviewBox=/);
    assert.doesNotMatch(artwork, /<image\b|data:image\//i);
  }
});

test("every interface language has the same messages and parameters", () => {
  const codes = "en es pt-BR zh-CN ru ar tr id fr de it fa".split(" ");
  assert.deepEqual(Object.keys(languages), codes);
  const read = file => fs.readFileSync(path.join(SERVER_DIR,file),"utf8");
  const baseline = JSON.parse(read("locales/en.json"));
  const keys = Object.keys(baseline).sort();
  const params = text => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
  for (const code of codes) {
    const pack = JSON.parse(read("locales/"+code+".json"));
    assert.equal(pack["ui.title"], "PSStats", code);
    assert.deepEqual(Object.keys(pack).sort(), keys, code);
    for (const key of keys) {
      assert.ok(typeof pack[key] === "string" && pack[key].trim() && !/[<>\uFFFD]/.test(pack[key]),code+" "+key);
      assert.deepEqual(params(pack[key]), params(baseline[key]),code+" "+key);
    }
    assert.equal(direction(code), ["ar","fa"].includes(code)?"rtl":"ltr");
  }
  for (const file of ["app.js","i18n.js","member-ui.js","activity-ui.js","visibility-ui.js"]) {
    const source = read(file);
    for (const [,key] of source.matchAll(/["']((?:activity|games|member|reference|ui|visibility)\.[A-Za-z_]+)["']/g)) {
      assert.ok(Object.hasOwn(baseline,key), file+" uses "+key);
    }
    for (const [,key] of source.matchAll(/\bmsg\("(\w+)"\)/g)) assert.ok(Object.hasOwn(baseline,"member."+key),key);
  }
});

test("worker reuses its fingerprinted shell and admits only public documents and assets on a miss", async () => {
  const origin = "https://example.test";
  const prefix = "/assets/test-release/";
  const cached = new Map([["/", new Response("cached shell")]]);
  const key = req => typeof req === "string" ? req : req.url;
  const cache = {match: async req => cached.get(key(req))?.clone(), put: async (req, res) => cached.set(key(req), res)};
  const events = {};
  let network, fetches = 0;
  const worker = fs.readFileSync(path.join(SERVER_DIR, "sw.js"), "utf8").replaceAll("__RELEASE__", "test-release");
  runInNewContext(worker, {
    self: {location: {origin}, addEventListener: (name, fn) => events[name] = fn},
    URL, Request, caches: {open: async () => cache, match: cache.match},
    fetch: () => { fetches++; return network; }
  });
  function dispatch(path, mode, init) {
    const request = {url: origin + path, mode, method: "GET", headers: new Headers(), ...init};
    const work = [];
    let response;
    events.fetch({request, respondWith(promise) { response = promise; }, waitUntil(promise) { work.push(promise); }});
    return {response, work};
  }
  const navigation = dispatch("/", "navigate");
  assert.equal(await (await navigation.response).text(), "cached shell");
  assert.equal(fetches, 0);
  cached.delete("/");
  network = Promise.resolve(new Response(prefix + " updated html", {headers: {"Content-Type": "text/html"}}));
  const miss = dispatch("/", "navigate");
  await miss.response;
  await Promise.all(miss.work);
  assert.equal(await (await cache.match("/")).text(), prefix + " updated html");
  for (const response of [
    new Response("/assets/another-build/app.js", {headers: {"Content-Type":"text/html"}}),
    new Response(prefix + " cookie-specific", {headers: {"Content-Type":"text/html", Vary:"Cookie"}})
  ]) {
    network = Promise.resolve(response);
    const update = dispatch("/about.html", "navigate");
    await update.response;
    await Promise.all(update.work);
    assert.equal(await cache.match("/about.html"), undefined);
    assert.equal(await (await cache.match("/")).text(), prefix + " updated html");
  }
  for (const path of [prefix + "locales/zh-CN.json", prefix + "icons/psapp/gold.svg"]) {
    network = Promise.resolve(new Response("public bytes"));
    const first = dispatch(path, "cors");
    assert.equal(await (await first.response).text(), "public bytes");
    await Promise.all(first.work);
    const count = fetches;
    assert.equal(await (await dispatch(path, "cors").response).text(), "public bytes");
    assert.equal(fetches, count);
  }
  network = Promise.resolve(new Response("sensitive", {headers: {"Cache-Control": "private, no-store"}}));
  const skipped = dispatch(prefix + "test.svg", "cors");
  await skipped.response;
  await Promise.all(skipped.work);
  assert.equal(await cache.match(origin + prefix + "test.svg"), undefined);
  for (const path of ["/api/auth/me", "/downloads/psstats-connect.elf", "/dev/sample-view/games.json", "/unknown"]) {
    assert.equal(dispatch(path, "navigate").response, undefined);
  }
  assert.equal(dispatch("/", "navigate", {headers: new Headers({Authorization: "test"})}).response, undefined);
});

test("a replacement worker claims live pages and can serve their previous immutable assets", async () => {
  const origin = "https://example.test";
  const latest = "c".repeat(16), previous = "b".repeat(16), oldest = "a".repeat(16);
  const root = "/assets/" + latest + "/";
  const oldAsset = origin + "/assets/" + previous + "/lazy.js";
  const prefix = "ps5stats-shell-";
  const keys = [prefix + oldest, "member-cache", prefix + previous, prefix + latest];
  const calls = [], events = {};
  const lifetime = name => new Promise((resolve, reject) => events[name]({
    waitUntil(task) { Promise.resolve(task).then(resolve, reject); }
  }));
  const cache = {addAll: async () => calls.push("precache"), put: async () => calls.push("shell")};
  const sw = fs.readFileSync(path.join(SERVER_DIR, "sw.js"), "utf8").replaceAll("__RELEASE__", latest);
  runInNewContext(sw, {
    self: {location: {origin}, addEventListener: (name, fn) => events[name] = fn,
      skipWaiting: async () => calls.push("skip"), clients: {claim: async () => calls.push("claim")}},
    caches: {keys: async () => keys, open: async () => cache, delete: async name => calls.push(name),
      match: async (req, {cacheName}) => cacheName === prefix + previous && req.url === oldAsset ? new Response("old JS") : undefined},
    URL, Request, fetch: async () => new Response(root + "app.js", {headers: {"Content-Type": "text/html"}})
  });
  await lifetime("install");
  await lifetime("activate");
  assert.deepEqual(calls, ["precache", "shell", "skip", "claim", prefix + oldest]);
  let reply;
  events.message({data: {type: "get-shell-release"}, source: {postMessage: msg => reply = msg}});
  assert.equal(reply.type, "shell-release");
  assert.equal(reply.root, root);
  let response;
  events.fetch({request: new Request(oldAsset), respondWith(task) { response = task; }});
  assert.equal(await (await response).text(), "old JS");
});

test("a language switch persists only the choice, formats Gregorian dates and quantities and updates direction", async tctx => {
  const saved = new Map();
  Object.defineProperties(globalThis, {
    document:{configurable:true,value:{documentElement:{},title:""}},
    localStorage:{configurable:true,value:{getItem:k=>saved.get(k),setItem:(k,v)=>saved.set(k,v)}}
  });
  tctx.mock.method(globalThis,"fetch",async url=>Response.json(JSON.parse(fs.readFileSync(fileURLToPath(url),"utf8"))));
  try {
    await initLanguage();
    assert.equal(document.documentElement.lang,"en");
    assert.equal(document.title,"PSStats");
    assert.equal(t("ui.language"),"Language");
    assert.equal(saved.size,0);
    await setLanguage("fa");
    assert.equal(saved.get(languageStorageKey),"fa");
    assert.equal(document.documentElement.dir,"rtl");
    assert.match(fmtNumber(123),/۱۲۳/);
    assert.match(stamp("2026-11-30T18:00:00Z"),/۲۰۲۶/);
    assert.ok(!/hours|minutes|小时/.test(duration(3660)));
    assert.match(percent(91),/۹۱/);
    await setLanguage("zh-CN");
    assert.equal(document.documentElement.dir,"ltr");
    assert.equal(t("ui.language"),"语言");
    await setLanguage("unknown");
    assert.equal(document.documentElement.lang,"en");
  } finally { delete globalThis.document; delete globalThis.localStorage; }
});

test("dev/sample-view fixtures are valid JSON for ?demo=1 mode", () => {
  const base = path.join(SERVER_DIR, "dev", "sample-view");
  const summary = JSON.parse(fs.readFileSync(path.join(base, "summary.json"), "utf8"));
  const games = JSON.parse(fs.readFileSync(path.join(base, "games.json"), "utf8"));
  const saves = JSON.parse(fs.readFileSync(path.join(base, "saves.json"), "utf8"));

  assert.equal(summary.totals.games, games.games.length);
  assert.ok(saves.saves.length > 0);

  for (const g of games.games) {
    const detail = JSON.parse(fs.readFileSync(path.join(base, "game", `${g.titleId}.json`), "utf8"));
    assert.equal(detail.titleId, g.titleId);
  }
});

test("public build precaches lazy page modules in sw.js SHELL_ASSETS", async () => {
  const { execFileSync } = await import("node:child_process");
  execFileSync(process.execPath, ["tools/build_public.mjs"], { cwd: SERVER_DIR, stdio: "pipe" });
  const builtSw = fs.readFileSync(path.join(SERVER_DIR, "public", "sw.js"), "utf8");
  const match = /const SHELL_ASSETS = (\[[^\n]+\]);/.exec(builtSw);
  assert.ok(match, "SHELL_ASSETS array present in built sw.js");
  const shellAssets = JSON.parse(match[1]);
  for (const prefix of ["app.css", "app.js", "member-ui-", "friends-ui-", "chat-ui-", "help-ui-", "profile-editor-", "activity-ui-", "visibility-ui-"]) {
    assert.ok(shellAssets.some(item => item.includes("/" + prefix)), `expected ${prefix} in SHELL_ASSETS`);
  }
  const indexHtml = fs.readFileSync(path.join(SERVER_DIR, "public", "index.html"), "utf8");
  assert.ok(!indexHtml.includes("friends-ui-"), "lazy modules should not be modulepreloaded in index.html");
});
