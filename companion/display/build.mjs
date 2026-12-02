import { readFile, writeFile, mkdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { languages } from "../../server/i18n.js";
import { cup, icon, trophyDefs } from "../../server/icons.js";
import { MAX_PROFILE_BYTES, normalizeProfile } from "../../server/lib/memberProfile.js";

const server = new URL("../../server/", import.meta.url);
const runFile = promisify(execFile);
const read = async url => readFile(url, "utf8");
const readJson = async url => JSON.parse(await read(url));
const dataUrl = (type, bytes) => "data:" + type + ";base64," + Buffer.from(bytes).toString("base64");
const jsonForHtml = object => JSON.stringify(object).replace(/</g, "\\u003c").replace(/[\u2028\u2029]/g,
  value => value === "\u2028" ? "\\u2028" : "\\u2029");

async function example() {
  const root = new URL("dev/sample-view/", server);
  const index = await readJson(new URL("games.json", root));
  const games = [], artwork = {};
  for (const { titleId } of index.games) {
    const game = await readJson(new URL("game/" + titleId + ".json", root));
    games.push(game);
    // Package the original covers as PNG so the TV preview needs no WebP decoder.
    const cover = fileURLToPath(new URL("covers/" + titleId + ".webp", root));
    const { stdout } = await runFile("ffmpeg", ["-v", "error", "-nostdin", "-i", cover,
      "-frames:v", "1", "-c:v", "png", "-f", "image2pipe", "pipe:1"],
      {encoding:"buffer", maxBuffer:4 * 1024 * 1024, windowsHide:true});
    artwork[titleId] = dataUrl("image/png", stdout);
  }
  return {profile: normalizeProfile({schema:"ps5stats.profile/1", capturedAt:index.generatedAt, profileName:"Demo", games}), artwork};
}

// The shell has no network or filesystem bridge. The embedding app can deliver a fresh
// ps5stats.profile/1 document to its presentation API whenever the active player changes.
export async function buildDisplay({profile = null, demo = false} = {}) {
  if (profile && demo) throw new Error("Choose either a local profile or sample data.");
  let data = {profile: profile && normalizeProfile(profile), artwork:{}};
  if (demo) data = await example();
  const [style, view, library, qr, qrLicense, logo] = await Promise.all([
    read(new URL("screen.css", import.meta.url)), read(new URL("screen.mjs", import.meta.url)),
    read(new URL("library.js", server)), read(new URL("vendor/qrcode.js",server)),
    read(new URL("vendor/qrcode.LICENSE.txt",server)), readFile(new URL("icons/icon-192.png", server))
  ]);
  const packs = {};
  for (const locale of Object.keys(languages)) {
    const full = await readJson(new URL("locales/" + locale + ".json", server));
    packs[locale] = Object.fromEntries(Object.entries(full).filter(([key]) =>
      key.startsWith("games.") || key.startsWith("ui.") ||
      ["member.pair_title","tv.code","tv.scan","tv.expired","tv.remaining"].includes(key)));
  }
  const images = { logo:dataUrl("image/png",logo), cups:{}, glyphs:{} };
  for (const grade of ["platinum","gold","silver","bronze"]) images.cups[grade] = cup(grade,32);
  for (const key of ["back","right","trophy","clock","games"]) images.glyphs[key] = icon(key,24);
  const boot = { ...data, demo, languages, packs, images };
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
<title>PSStats</title><link rel="icon" href="${images.logo}"><style>${style}</style></head>
<body>${trophyDefs}<div id="app"></div><script type="text/plain" id="qr-license">${qrLicense.replace(/</g,"&lt;")}</script>
<script type="application/json" id="boot">${jsonForHtml(boot)}</script>
<script type="module">
import {makeLibrary} from "${dataUrl("text/javascript",library)}";
import {startDisplay} from "${dataUrl("text/javascript",view)}";
import qrcode from "${dataUrl("text/javascript",qr)}";
const data = document.getElementById("boot");
const boot = JSON.parse(data.textContent);
data.remove();
startDisplay(document.getElementById("app"), makeLibrary, qrcode, boot);
</script></body></html>`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [out, flag, input, ...rest] = process.argv.slice(2);
  if (!out || rest.length || (flag && flag !== "--demo" && flag !== "--profile") ||
      (flag === "--profile" ? !input : Boolean(input))) {
    throw new Error("Usage: node display/build.mjs OUTPUT.html [--demo | --profile FILE.json]");
  }
  let profile;
  if (input) {
    const bytes = await readFile(input);
    if (bytes.length > MAX_PROFILE_BYTES) throw new Error("Profile exceeds the PSStats size limit.");
    profile = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
  }
  const document = await buildDisplay({profile, demo:flag === "--demo"});
  await mkdir(dirname(resolve(out)), {recursive:true});
  await writeFile(out, document);
}
