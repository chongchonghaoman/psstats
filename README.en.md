<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/brand/banner-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="./docs/brand/banner-light.png">
  <img alt="PSStats — PS5 Playtime, Trophies & Library Right on Your Phone" src="./docs/brand/banner-light.png" width="100%">
</picture>

<br><br>

<h1>PSStats</h1>

<p>
  <strong>PS5 playtime, 4-grade trophy progress, and game cover art right on your phone.</strong><br>
  Native PlayStation 5 telemetry collector paired with an installable iPhone PWA — QR pairing and 15-minute incremental sync built in.
</p>

<p>
  <a href="./README.md">简体中文</a> &nbsp;|&nbsp; <strong>English</strong>
</p>

<p>
  <a href="https://ps.metrolabs.mobi"><img src="https://img.shields.io/badge/PWA-ps.metrolabs.mobi-0A84FF?style=flat-square" alt="Live PWA"></a>
  <a href="https://github.com/chongchonghaoman/psstats/releases/tag/v0.3.5"><img src="https://img.shields.io/badge/PS5_ELF-v0.3.5-1C2430?style=flat-square" alt="PS5 ELF v0.3.5"></a>
  <img src="https://img.shields.io/badge/Themes-Light_%C2%B7_Dark_%C2%B7_PS_App-334155?style=flat-square" alt="3 Themes">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-475569?style=flat-square" alt="MIT License"></a>
</p>

<p>
  <a href="#walkthrough">Walkthrough</a> &nbsp;·&nbsp;
  <a href="#highlights">Highlights</a> &nbsp;·&nbsp;
  <a href="#pairing--sync-details">Pairing & Sync</a> &nbsp;·&nbsp;
  <a href="#screenshots">Screenshots</a> &nbsp;·&nbsp;
  <a href="#build--test">Build & Test</a>
</p>

</div>

---

## v0.3.5 · Automatic updates and offline playtime

[Download ZIP with signed manifest](https://github.com/chongchonghaoman/psstats/releases/download/v0.3.5/PSStats-v0.3.5.zip) · [Download PS5 ELF (v0.3.5)](https://github.com/chongchonghaoman/psstats/releases/download/v0.3.5/psstats-connect.elf) · [Release notes and checksums](https://github.com/chongchonghaoman/psstats/releases/tag/v0.3.5) · [Repository copy](./server/downloads/psstats-connect.elf) · [Build and test](./tv_app/BUILD.md)

If your console does not report playtime, keep PSStats Connect running while you play. It tracks confirmed foreground time, saves it locally while offline and syncs when you reconnect. Reliable console playtime still takes priority.

- **Count each interval once.** The client checks for overlap when the console catches up, logs arrive late or an upload is retried. It pauses if it cannot confirm the player, title or foreground state. Trophies alone cannot reconstruct past playtime.
- **Reduce writes.** The independent timer normally saves in the background every 10 seconds. Opening the system menu, switching games or closing a game triggers an earlier save. Large records normally need only the changed blocks written.
- **Keep the final seconds.** A normal shutdown waits for pending saves. Abrupt power loss can discard unsaved time, especially when slow storage lengthens the save interval.

**Build 30503** enables automatic updates by default for verified internal installations with compatible firmware. A saved Off, Notify only or Automatic setting takes priority. For a manual upgrade, stop the client, back up the ELF, keep the entire `/data/ps5stats/` directory and install both `psstats-connect.elf` and `psstats-connect.elf.manifest` in your existing `/data/ps5_autoloader/` directory. Without a verified pair the default is Notify only. The client only checks this internal location, even if launched elsewhere. For USB, PC transfers or manager imports, use manual updates. You can turn checks off on the console.

The client checks daily while running, pauses between chunks during tracked play, verifies the signature and digest and keeps a backup. Updates apply on the next normal launch. The ZIP includes manual recovery instructions.

### [v0.3.4 release notes](https://github.com/chongchonghaoman/psstats/releases/tag/v0.3.4)

- **PS5 trophies.** PSStats reads both known `TROPHY.UCP` header layouts and nested localized game titles. When a binding is missing, it links a game and a trophy set only if the name is unique on both sides. Ambiguous editions stay separate.
- **Cover art.** The game’s own icon takes priority. When it is missing, PSStats checks the trophy archive for a default or localized icon. After a rescan, the TV and the next upload use the updated binding.
- **Build compatibility.** The updated SDK includes changes for firmware 14.23, 14.40 and 14.42. Individual firmware versions still need testing on real consoles.

Thanks to [@AvelDev](https://github.com/AvelDev) for the [toolchain update in #2](https://github.com/chongchonghaoman/psstats/pull/2) and [@yanqifa](https://github.com/yanqifa) for the [trophy and cover fixes in #3](https://github.com/chongchonghaoman/psstats/pull/3). See the [sync guide](./server/README.md#player-sync-and-portable-profiles) and [privacy notice](https://ps.metrolabs.mobi/privacy.html).

## Walkthrough

From TV QR pairing and phone confirmation to outer-card trophy rows and live theme switching:

<div align="center">

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="./docs/demo/psstats-walkthrough-still.png">
  <img src="./docs/demo/psstats-walkthrough.webp" alt="PSStats Pairing and Mobile UI Walkthrough" width="92%">
</picture>

<p><sub>Prefer video? <a href="./docs/demo/psstats-walkthrough.mp4">Watch the 720p MP4 walkthrough (547 KB)</a> · All screenshots and demos use test accounts <code>User1</code> and <code>OrbitQA</code></sub></p>

</div>

---

## Highlights

| Capability | Details |
| --- | --- |
| **Outer-Card Playtime & 4-Grade Trophies** | Recent-game cards surface cover artwork, platform badge, total playtime, trophy completion percentage, and Platinum / Gold / Silver / Bronze counts directly on the outside; unearned platinums stay visible as a muted gray `0` icon. |
| **Three Switchable Themes** | Instant switching between **Light**, **Dark**, and a faithful **PlayStation App** theme. Stored locally before first paint so opening from the iOS Home Screen stays flicker-free even offline. |
| **Frictionless TV QR Pairing** | Running `psstats-connect.elf` displays a QR code and an 8-character code on your TV; scanning or typing it in the web app issues a revocable per-console token. |
| **15-Min SHA-256 Diff Sync & Cover Dedupe** | The background daemon re-checks local console state every `15` minutes, skips uploads when the SHA-256 digest matches, and uploads only missing cover images. |
| **Strictly One-Way Sync (`PS5 → Web`)** | Your console stays authoritative for game history and trophies; editing your display name or square-cropped avatar on the web never writes back to the console. |
| **Recaps, Timeline & 12 Languages** | Includes library search, monthly play calendar (`Asia/Shanghai`), chronological trophy timeline, global catalog lookup, friend links, and 12 UI languages (including RTL Arabic & Persian). |

---

## Pairing & Sync Details

### 1. Three Ways to Connect

1. **TV QR / Code Pairing (Recommended)**
   - Launch `psstats-connect.elf` on your PS5 and confirm that the TV reports v0.3.5. The website, `server/downloads/` and the GitHub release above provide the same file.
   - Your TV displays a QR code and an 8-character pairing code (`10`-minute TTL) pointing to `https://ps.metrolabs.mobi/#/connect/<CODE>`.
   - Scan with your phone or enter the code under **Connect & Import**, confirm binding, and the console immediately pushes your game list, trophies, and missing covers.

2. **LAN Helper Script (`ps5-profile-sync.py`)**
   - When syncing through a workstation on the same LAN, download `server/downloads/ps5-profile-sync.py` (with `--lang` locale support) to upload locally gathered profile snapshots.

3. **JSON Import & Export**
   - Export your cloud profile snapshot anytime or import any valid `ps5stats.profile/1` JSON file for backup or self-hosted migration.

### 2. Sync Architecture

```mermaid
flowchart LR
  PS5["PS5 Console<br/>psstats-connect.elf"] -->|"1. POST /api/device/start<br/>QR + 8-char code"| AUTH["Phone Browser / PWA<br/>Scan & /api/device/approve"]
  AUTH -->|"2. /api/device/poll<br/>Issue revocable psd2 token"| PS5
  PS5 -->|"3. RC8 automatic playtime sync<br/>POST /api/device/merge"| API["EdgeOne Cloud Functions"]
  PS5 -->|"4. /api/device/cover/check<br/>Upload missing artwork only"| API
  API -->|"5. Read projection & offline cache"| PWA["iPhone Home-Screen PWA<br/>Light / Dark / PS App"]
```

- **Account ownership** follows the registered PSStats account that approved the pairing. Pairing the same account again preserves its counters. Unlinking revokes the old device credential.
- **Zero-Redundancy 15-Min Polling**: `tv_app/src/cloud_sync.c` caches the last synced SHA-256 digest (`has_synced_sha`) and skips uploads completely when nothing changed between intervals.
- **On-Demand Cover Art**: After posting game metadata, the console checks cover hashes against `/api/device/cover/check` and uploads only artwork missing from the server.

### 3. Reboots, Media Tab Entry & Autoload

- The **PSStats** Media tile opens the local page. Closing that page leaves the background checks running with no session time limit. Open `http://<PS5_LAN_IP>:7788/health` on your LAN to see the version, PID and pairing status. If the port is busy, use the port in the startup notification (7789 or 7790). Open `/quit` to stop the client.
- A paired PS5 user syncs on startup. New users can scan the QR code on the pairing page. Keep the binding files and all `playclock-*` records. Run only one client version at a time.

**Choose one startup method for your existing jailbreak setup.**

1. For a Y2JB file list, put the ELF in `/data/ps5_autoloader/` on internal storage. Keep any existing entries in `autoload.txt` in that directory and add `psstats-connect.elf` on its own line, matching case. If using the higher-priority `ps5_autoloader/` at the root of a USB drive or an app-specific `ps5_autoloader_<TITLE_ID>/`, update the active configuration there. [Y2JB configuration](https://github.com/itsPLK/ps5-y2jb-autoloader#how-to-use)
2. In Payload Manager, import the new ELF from USB, add it to **Autoload** and save. When your jailbreak setup next starts Manager, it runs that list. If already configured, update the listed ELF. Adding a Y2JB text configuration changes how Manager starts by default. [Payload Manager guide](https://github.com/itsPLK/ps5-payload-manager#autoload)

elfldr runs each payload in a separate process. While PSStats is running, it checks the console’s saved playtime and trophies about every 15 minutes during play and after returning home. Some records may update only after a game exits. Game switching and rest-mode recovery have yet to be verified on hardware across firmware versions. If the OS terminates PSStats, returning home alone will leave syncing stopped until the configured autoloader runs again. [elfldr process model](https://github.com/ps5-payload-dev/elfldr)

- **Works with anti-ban / update-blocking DNS (`127.0.0.1` / `127.0.0.2`)**: **Never modifies PS5 system DNS settings** and never resolves Sony/PSN domains. When console DNS refuses or blocks resolution for `ps.metrolabs.mobi` (such as `dns_0x8041013d`), the payload resolves only `ps.metrolabs.mobi` in-process via public UDP DNS and HTTP-DNS while still verifying TLS certificates and guarding against uncalibrated console clocks.

---

## Screenshots

Captured from test accounts (`User1` and `OrbitQA-adeb9719`) across the available themes and card states:

| Recent Games & 4-Grade Trophy Row | Game Trophy Detail & Filter |
| :---: | :---: |
| <img src="./docs/images/recent-games.png" width="280" alt="Recent games outer card metrics"> | <img src="./docs/images/game-trophies.png" width="280" alt="Game trophy list filter"> |
| **PlayStation App Theme** | **Dark Theme Profile** |
| <img src="./docs/images/playstation-theme.png" width="280" alt="PlayStation App replica theme"> | <img src="./docs/images/profile-dark.png" width="280" alt="Dark theme profile"> |

---

## Build & Test

<details>
<summary>Repository Layout</summary>

| Path | Role |
| --- | --- |
| `server/` | Static iOS-first PWA (`app.js`, `appearance.js`, `i18n.js`, 12 locales) and EdgeOne `cloud-functions/` + `lib/` handlers |
| `tv_app/` | PS5 TV QR pairing screen and 15-minute incremental sync ELF sources |
| `companion/` | Shared TV pairing CSS layout and C binding / profile modules |
| `payload/` | Console profile, playtime, and trophy collectors plus TLS/HTTP2 transport |
| `stage1/` | Initial TV pairing entry and host tests |
| `out/` | Built ELFs and `.sha256` checksums |
| `tools/` · `tests/` | Toolchain setup, ELF verification, fixtures, and integration suites |
| `docs/` | Light/dark README banners, walkthrough media, and test-account screenshots |

</details>

<details>
<summary>Run Server Tests & Stage PWA Assets</summary>

Requires Node.js 20+:

```bash
# Run server unit and contract tests
cd server
npm ci --include=dev
node --test test/*.test.mjs

# Prepare clean PWA public assets for EdgeOne deployment
node tools/build_public.mjs
```

Append `?demo=1` to any route to inspect all screens and theme switches using built-in local sample data without a paired console.

See the [server guide](server/README.md) for deployment and build dependencies.

</details>

<details>
<summary>Build & Verify the PS5 ELF</summary>

The build uses the [PS5 Payload SDK](https://github.com/ps5-payload-dev/sdk) (`PS5_PAYLOAD_SDK`), a host C compiler and Python 3. Prepare BearSSL, SQLite and miniz as described in the [build guide](./tv_app/BUILD.md).

```bash
# Run host unit tests
make -C tv_app host-test

# Cross-compile PS5 ELF (writes out/psstats-v0.3.5.elf + .sha256)
make -C tv_app

# Verify built ELF output
(cd tv_app && sha256sum -c ../out/psstats-v0.3.5.elf.sha256)
```

</details>

---

## License

- Core codebase is licensed under the [MIT License](./LICENSE) (Copyright © 2026 LU YONGCHONG).
- Bundled third-party components in `tv_app/` and `companion/` retain their respective licenses ([cJSON](./server/downloads/cJSON.LICENSE.txt) MIT, [GPL-3.0-or-later](./LICENSES/GPL-3.0-or-later.txt)).
