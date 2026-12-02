import { randomBytes } from "node:crypto";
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
config.schedules.find(task => task.name === "daily-psn-trophy-catalog").payload.ticket = randomBytes(32).toString("hex");
await writeFile(path.join(stage, "edgeone.json"), JSON.stringify(config, null, 2) + "\n", {mode: 0o600});
