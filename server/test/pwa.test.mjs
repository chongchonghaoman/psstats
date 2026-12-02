import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { cup, trophyGrades } from "../icons.js";
import { languages, direction, languageStorageKey, initLanguage, setLanguage, t, duration, stamp, percent, fmtNumber } from "../i18n.js";

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

test("all four trophy grades render scalable artwork and are cached offline", () => {
  const sw = fs.readFileSync(path.join(SERVER_DIR, "sw.js"), "utf8");
  const cached = runInNewContext(sw + "\nSHELL_ASSETS", {self: {addEventListener() {}}});
  assert.deepEqual(trophyGrades, ["platinum", "gold", "silver", "bronze"]);
  for (const grade of trophyGrades) {
    const src = `./icons/psapp/${grade}.svg`;
    for (const size of [20, 30]) {
      const markup = cup(grade, size);
      assert.ok(markup.includes(`src="${src}"`));
      assert.ok(markup.includes(`width="${size}" height="${size}"`));
    }
    assert.ok(cached.includes(src), src);
    const artwork = fs.readFileSync(path.join(SERVER_DIR, src), "utf8");
    assert.match(artwork, /<svg\b[^>]*\bviewBox=/);
    assert.doesNotMatch(artwork, /<image\b|data:image\//i);
  }
});

test("every interface language has the same messages, parameters and offline coverage", () => {
  const codes = "en es pt-BR zh-CN ru ar tr id fr de it fa".split(" ");
  assert.deepEqual(Object.keys(languages), codes);
  const read = file => fs.readFileSync(path.join(SERVER_DIR,file),"utf8");
  const baseline = JSON.parse(read("locales/en.json"));
  const keys = Object.keys(baseline).sort();
  const params = text => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
  const cached = runInNewContext(read("sw.js") + "\nSHELL_ASSETS", {self:{addEventListener(){}}});
  for (const code of codes) {
    const pack = JSON.parse(read("locales/"+code+".json"));
    assert.equal(pack["ui.title"], "PSStats", code);
    assert.deepEqual(Object.keys(pack).sort(), keys, code);
    for (const key of keys) {
      assert.ok(typeof pack[key] === "string" && pack[key].trim() && !/[<>\uFFFD]/.test(pack[key]),code+" "+key);
      assert.deepEqual(params(pack[key]), params(baseline[key]),code+" "+key);
    }
    assert.equal(direction(code), ["ar","fa"].includes(code)?"rtl":"ltr");
    assert.ok(cached.some(asset=>asset.split("?")[0]==="./locales/"+code+".json"));
  }
  for (const file of ["app.js","i18n.js","member-ui.js","activity-ui.js"]) {
    const source = read(file);
    for (const [,key] of source.matchAll(/["']((?:activity|games|member|reference|ui)\.[A-Za-z_]+)["']/g)) {
      assert.ok(Object.hasOwn(baseline,key), file+" uses "+key);
    }
    for (const [,key] of source.matchAll(/\bmsg\("(\w+)"\)/g)) assert.ok(Object.hasOwn(baseline,"member."+key),key);
  }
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
