import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Developer tool. The deployed site serves the checked-in PNGs.
const source = fileURLToPath(new URL("../branding/panel-logo.png", import.meta.url));
const icons = new URL("../icons/", import.meta.url);
mkdirSync(icons, {recursive: true});

for (const size of [32, 180, 192, 512]) {
  const output = fileURLToPath(new URL(`icon-${size}.png`, icons));
  execFileSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y", "-i", source,
    "-vf", `scale=${size}:${size}:flags=lanczos`, "-frames:v", "1",
    "-map_metadata", "-1", "-compression_level", "9", "-update", "1", output
  ], {stdio: "inherit"});
}
