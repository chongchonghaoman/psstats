import { cp, mkdir } from "node:fs/promises";

// Only these PWA assets are public. Scheduler configuration belongs to the build and function.
const assets = ["index.html", "about.html", "privacy.html", "terms.html", "public-info.css", "appearance.js", "app.js", "app.css", "member-ui.js", "member.css", "activity-ui.js", "activity.css",
  "library.js", "icons.js", "i18n.js", "locales", "manifest.webmanifest", "sw.js", "icons", "branding/showcase", "downloads/ps5-profile-sync.py",
  "friends-ui.js", "friends.css", "ps-app.css", "ps-discover.js", "ps-discover.css",
  "profile-avatar.js", "profile-editor.js", "profile-editor.css",
  "pair-scanner.js", "console.html", "console-display.js", "console.css", "vendor/jsQR.js", "vendor/jsQR.LICENSE.txt",
  "vendor/qrcode.js", "vendor/qrcode.LICENSE.txt", "vendor/gsap/gsap.min.js", "vendor/gsap/ScrollTrigger.min.js", "vendor/gsap/DrawSVGPlugin.min.js",
  "downloads/psstats-connect.elf", "downloads/cJSON.LICENSE.txt"];
await mkdir("public", {recursive: true});
for (const asset of assets) await cp(asset, "public/" + asset, {recursive: true});
