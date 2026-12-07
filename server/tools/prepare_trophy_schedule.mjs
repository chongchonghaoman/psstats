import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Run on a staged Makers release. The ticket belongs only to this scheduler and is rotated per release.
const template = new URL("../edgeone.json", import.meta.url);
const stage = process.argv[2];
if (!stage || path.resolve(stage) === path.dirname(fileURLToPath(template))) {
  throw new Error("Pass a separate, linked Makers staging directory");
}
const project = JSON.parse(await readFile(path.join(stage, ".edgeone", "project.json"), "utf8"));
if (project.Name !== "ps-metrolabs") throw new Error("Expected the ps-metrolabs project");
const config = JSON.parse(await readFile(template, "utf8"));
// Makers reads headers from the staged configuration. Scope immutable caching to
// this build before upload, including when the platform reruns the same build.
execFileSync(process.execPath, ["tools/build_public.mjs"], {cwd: stage, stdio: "inherit"});
const index = await readFile(path.join(stage, "public", "index.html"), "utf8");
const entry = index.match(/<script type="module" src="(\/assets\/[a-f0-9]{16}\/)app\.js"/);
if (!entry) throw new Error("Missing fingerprinted app entry in staged build");
config.headers.find(rule => rule.source === "/assets/__RELEASE__/*").source = entry[1] + "*";
config.schedules.find(task => task.name === "daily-psn-trophy-catalog").payload.ticket = randomBytes(32).toString("hex");
await writeFile(path.join(stage, "edgeone.json"), JSON.stringify(config, null, 2) + "\n", {mode: 0o600});
