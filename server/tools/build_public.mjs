import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { build, transform } from "esbuild";
import { authMarkup } from "../member-ui.js";
import { languages } from "../i18n.js";

// Only these PWA assets are public. Scheduler configuration belongs to the build and function.
const assets = ["index.html", "about.html", "privacy.html", "terms.html", "public-info.css", "appearance.js", "app.js", "app.css", "member-ui.js", "member.css", "activity-ui.js", "activity.css",
  "library.js", "private-images.js", "icons.js", "i18n.js", "locales", "manifest.webmanifest", "sw.js", "icons", "branding/showcase", "downloads/ps5-profile-sync.py",
  "friends-ui.js", "friends.css", "ps-app.css", "social.css", "chat-ui.js", "help-ui.js",
  "visibility-ui.js", "profile-avatar.js", "profile-editor.js", "profile-editor.css",
  "pair-scanner.js", "console.html", "console-display.js", "console.css", "vendor/jsQR.js", "vendor/jsQR.LICENSE.txt",
  "vendor/qrcode.js", "vendor/qrcode.LICENSE.txt", "vendor/gsap/gsap.min.js", "vendor/gsap/ScrollTrigger.min.js", "vendor/gsap/DrawSVGPlugin.min.js",
  "downloads/psstats-connect.elf", "downloads/cJSON.LICENSE.txt"];
await mkdir("public", {recursive: true});
for (const asset of assets) await cp(asset, "public/" + asset, {recursive: true});

// Publish the release pair only. Never copy the signing workspace or a directory of fixtures.
const clientFile = "downloads/psstats-connect.elf";
const receipt = await readFile(clientFile + ".manifest", "utf8");
const buildId = /^build=([1-9][0-9]{0,9})$/m.exec(receipt)?.[1];
const digestHex = createHash("sha256").update(await readFile(clientFile)).digest("hex");
if (!buildId || !receipt.startsWith("PSStats-Connect\n") || !receipt.includes("\nsha256=" + digestHex + "\n")) {
  throw new Error("Mismatched PSStats Connect release files");
}
const channel = "public/updates/psstats-connect/";
await mkdir(channel + buildId, {recursive: true});
await cp(clientFile, channel + buildId + "/psstats-connect.elf");
await cp(clientFile + ".manifest", "public/" + clientFile + ".manifest");
await cp(clientFile + ".manifest", channel + "stable.manifest");

// Keep the original public URLs revalidatable for clients upgrading from older workers.
// Current pages use one immutable namespace for modules and their relative dependencies.
const files = new Map();
async function collect(name) {
  const entries = await readdir(name, {withFileTypes: true});
  for (const entry of entries) {
    const file = name + "/" + entry.name;
    if (entry.isDirectory()) await collect(file);
    else if (entry.isFile()) files.set(file, await readFile(file));
  }
}
for (const dir of ["icons", "branding/showcase", "locales"]) await collect(dir);
for (const file of assets.filter(name => name.startsWith("vendor/"))) files.set(file, await readFile(file));

const target = ["es2020", "safari15"];
const js = await build({
  entryPoints: ["app.js", "console-display.js"], bundle: true, splitting: true, format: "esm",
  target, minify: true, metafile: true, write: false, outdir: "bundle",
  external: ["./vendor/gsap/*", "./vendor/jsQR.js"],
  chunkNames: "[name]-[hash]"
});
for (const file of js.outputFiles) files.set(path.basename(file.path), file.contents);

const pages = assets.filter(name => name.endsWith(".html"));
const templates = new Map(await Promise.all(pages.map(async file => [file, await readFile(file, "utf8")])));
const styles = /<link rel="stylesheet" href="\.?\/([\w-]+\.css)(?:\?[^"]+)?">/g;
const home = templates.get("index.html");
const sheets = [...home.matchAll(styles)].map(match => match[1]);
const css = (await Promise.all(sheets.map(file => readFile(file, "utf8")))).join("\n");
const firstScreen = [...css.matchAll(/\/\* first-screen:start \*\/([\s\S]*?)\/\* first-screen:end \*\//g)].map(m => m[1]).join("\n");
const inlineStyle = (await transform(firstScreen, {loader: "css", minify: true, target})).code;
const boot = (await transform(await readFile("tools/first_screen.js", "utf8"), {minify: true, target})).code;
const guestMarkup = authMarkup({theme: "dark"});
files.set("app.css", (await transform(css, {loader: "css", minify: true, target})).code);
for (const file of ["public-info.css", "console.css"]) files.set(file, await readFile(file));
const appearance = (await transform(await readFile("appearance.js", "utf8"), {minify: true, target})).code.trim();
const sw = await readFile("sw.js", "utf8");
const manifest = await readFile("manifest.webmanifest", "utf8");

const digest = createHash("sha256").update(await readFile(new URL(import.meta.url))).update(sw).update(manifest).update(appearance);
digest.update(inlineStyle).update(boot).update(guestMarkup);
digest.update(await readFile("middleware.js"));
for (const [name, bytes] of [...files, ...templates].sort(([a], [b]) => a < b ? -1 : 1)) {
  digest.update(name).update("\0").update(bytes).update("\0");
}
const release = digest.digest("hex").slice(0, 16);
const root = "/assets/" + release + "/";
async function publish(name, contents) {
  await mkdir(path.dirname("public/" + name), {recursive: true});
  await writeFile("public/" + name, contents);
}
// Image markup in JS resolves against the document. Module imports and locale URLs
// already resolve relative to the module in the versioned directory.
const imagePaths = text => text.replace(/\.\/(icons|branding\/showcase)\//g, (_, dir) => root + dir + "/");
for (const [name, bytes] of files) {
  const contents = name.endsWith(".js") && !name.startsWith("vendor/") ? imagePaths(Buffer.from(bytes).toString()) : bytes;
  await publish(root.slice(1) + name, contents);
}

function collectImports(output, {dynamic = false} = {}, seen = new Set()) {
  for (const item of js.metafile.outputs[output].imports) {
    if (item.external || seen.has(item.path)) continue;
    if (!dynamic && item.kind !== "import-statement") continue;
    seen.add(item.path);
    collectImports(item.path, {dynamic}, seen);
  }
  return [...seen];
}
const critical = collectImports("bundle/app.js").map(file => root + path.basename(file));
const shellModules = collectImports("bundle/app.js", {dynamic: true}).map(file => root + path.basename(file));
const guestEntry = Object.entries(js.metafile.outputs).find(([, output]) => output.entryPoint === "member-ui.js")[0];
const guestModule = root + path.basename(guestEntry);
const shellAssets = [...new Set([root + "app.css", root + "app.js", ...shellModules, guestModule])];
const moduleHints = critical.map(url => '<link rel="modulepreload" href="' + url + '">').join("\n  ");
for (const [page, template] of templates) {
  let html = template.replace(/<script src="\.?\/appearance\.js[^"]*"><\/script>/, () => "<script>" + appearance + "</script>");
  if (page === "index.html") {
    html = html.replace(styles, (_, sheet) => sheet === sheets[0] ? '<style>' + inlineStyle + '</style>\n  <link rel="stylesheet" href="' + root + 'app.css" media="print" onload="this.media=\'all\'">' : "");
    html = html.replace("<!-- build:guest-shell -->", () => '<template id="guest-shell" data-entry="check" data-assets="' + root +
      '" data-languages="' + Object.keys(languages).join(" ") + '">' +
      imagePaths(guestMarkup) + '</template><script>' + boot + '</script>');
    html = html.replace("</head>", moduleHints + "\n</head>");
  }
  html = html.replace(/(src|href)="\.?\/((?:icons\/[^"?]+|[\w-]+\.(?:js|css)))(?:\?v=[^"]*)?"/g,
    (_, attr, file) => attr + '="' + root + file + '"');
  await publish(page, html);
  if (page === "index.html") {
    await publish("first-visit.html", html.replace('data-entry="check"', 'data-entry="guest"')
      .replace("</head>", '<link rel="modulepreload" href="' + guestModule + '">\n</head>'));
    await publish("shell.html", html);
  }
}
await publish("manifest.webmanifest", imagePaths(manifest));
await publish("sw.js", sw.replaceAll("__RELEASE__", release).replace("/* build:entry-assets */ []",
  JSON.stringify(shellAssets)));
console.log("Published " + root + " with " + shellAssets.length + " cached static assets (" + (2 + critical.length) + " critical).");
