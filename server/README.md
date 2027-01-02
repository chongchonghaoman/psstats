# ps5stats server & PWA (`server/`)

EdgeOne Makers (Node 20) cloud functions + vanilla JS mobile-first PWA for `ps.metrolabs.mobi`.

## Directory Layout

- `cloud-functions/` — EdgeOne functions for the private console archive, player accounts, device pairing and the PWA.
- `lib/` — Pure request handlers, auth helpers, blob store helpers, and `lib/ingest/*` parsers
- `index.html`, `app.js`, `app.css`, `library.js`, `icons.js`, `manifest.webmanifest`, `sw.js`, `icons/` — Static PWA shell. The library projection supplies identified games, playtime and unique trophy totals to each screen.
- `tools/` — Local utilities (`make_pass_hash.mjs`, `make_icons.mjs`)
- `dev/sample-view/` — Fake `view/*.json` fixtures for `?demo=1` UI review (not used at runtime)
- `test/` — `node:test` unit & integration suites

> Deployment note: Use the linked staging directory for `ps-metrolabs`. Include the runtime sources, `edgeone.json`, and `tools/build_public.mjs`. Install the staged build dependencies with `npm ci --include=dev`. Before uploading, run `node server/tools/prepare_trophy_schedule.mjs <staging-directory>` from the repository root. It builds the public PWA, scopes the immutable cache rule to its fingerprint, and writes a random callback ticket to the staged configuration.

The PWA opens in English. Players choose a language on the sign-in screen or under Settings. The selection stays in that browser. Arabic and Persian use a right-to-left layout. The interface strings live in `locales/<language>.json`. The standalone sync companion accepts the same language codes with `--lang`.

## Environment Variables

| Variable | Required | Description |
| --- | --- | --- |
| `PS5_UPLOAD_TOKEN` | Yes (for PS5 sync) | Bearer token (≥ 32 chars) used by `ps5stats.elf` |
| `PS5_REQUIRE_HMAC` | Optional (`"1"`) | Require `X-PS5-Timestamp` + `X-PS5-Signature` HMAC on `/api/ps5/upload` |
| `PS5_QUOTA_BYTES` | Optional | Total content-addressed object quota in bytes (default `943718400`, 900 MiB) |
| `PS5_SESSION_SECRET` | Yes (for PWA) | HMAC-SHA256 signing secret (≥ 32 chars) for the `ps5s` cookie |
| `GOOGLE_CLIENT_ID` | Optional (Google sign-in) | Public OAuth client ID for this site's Google **Web application** |

For Google sign-in, add `https://ps.metrolabs.mobi` to the web client's Authorized JavaScript origins, configure the Google audience for the intended players, and set `GOOGLE_CLIENT_ID` in the production environment before deploying. The site uses the Google-rendered button and popup callback. Username and password registration works independently. [Google Identity setup](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid)

## API Reference

### PS5 Payload APIs (`Authorization: Bearer <PS5_UPLOAD_TOKEN>`)

- `GET /api/ps5/health` (no auth) → `200 { ok: true, service: "ps5stats", version: "0.2.0" }`
- `POST /api/ps5/objects/check` `{ hashes: string[] }` (≤ 500 64-hex SHA-256)
  → `200 { ok: true, missing: string[], quota: { used, limit } }`
- `POST /api/ps5/object`
  Headers: `X-Object-Sha256`, `X-Object-Raw-Size`, `X-Object-Encoding: deflate|identity` (body ≤ 5 MiB)
  → `200 { ok: true, stored: boolean, existing: boolean, sha256, raw, bytes }`
  → `400 hash_mismatch` if inflated size or SHA-256 does not match
  → `507 quota_exceeded` if `usage.bytes + stored > PS5_QUOTA_BYTES`
- `POST /api/ps5/upload`
  Supports single-part and multi-part (`X-PS5-Parts`, `X-PS5-Part`, `X-PS5-Upload-Id`), optional HMAC (`X-PS5-Timestamp`, `X-PS5-Signature`), and `X-PS5-Kind` (`survey` | `sync`).
  When `X-PS5-Kind: sync` completes, updates `latest/sync_meta.json` or `latest/sync_saves.json` and runs ingest, returning `{ ok, complete, key, bytes, sha256, ingest: { ok, games, warnings } }`.
- `POST /api/ps5/reingest`
  Re-runs ingest from `latest/sync_meta.json` + `latest/sync_saves.json` without re-uploading objects.

### Phone View Auth APIs

- `POST /api/auth/register` creates a player with a username and password and signs them in. The response includes a separate player number for login.
- `GET /api/auth/google` returns button availability and, when enabled, a browser-bound nonce and the public client ID. `POST /api/auth/google` verifies the returned Google ID token and starts a member session. The first sign-in creates a profile keyed by Google's stable subject. A matching email or display name never links a local account.
- `POST /api/auth/login` accepts a username or player number in `{ identity, password }`. The explicit `username` and `loginId` fields are also supported. Login and registration have separate attempt limits.
- `GET /api/auth/me` returns the signed-in account and session expiry. The `ps5s` cookie is HttpOnly, Secure and SameSite=Strict.
- Players can open **Edit profile** from their profile or Settings. `POST /api/member/identity` saves the current account’s optional display name and cropped photo together. Names allow 1–32 Unicode code points. The browser crops the selected image into a 256 × 256 JPEG of at most 96 KiB. Signed-in members retrieve the current photo via `GET /api/member/avatar?player=<player-number>&v=<sha256>`.
- `POST /api/auth/logout` → clears `ps5s` cookie.

### Phone View APIs (cookie `ps5s` required)

- `GET /api/view/summary` → `view/summary.json` (`Cache-Control: private, no-store`)
- `GET /api/view/games` → `view/games.json` (`Cache-Control: private, no-store`)
- `GET /api/view/activity` produces the signed-in player's monthly recap and chronological awards. Days use Asia/Shanghai. Coverage comes from daily playtime samples.
- `GET /api/view/trophy-reference?q=<name-or-NPWR>&platform=<platform>&page=<page>` searches the full public PSRay trophy directory. Each result includes its exact PSN pack ID and platforms. Omit the filters to browse the newest sets.
- `GET /api/view/trophy-reference/<NPWR>` returns the publisher's trophy names, zero-based PSN IDs, groups, grades and artwork. This read-only reference also serves games outside the player's library.
- `GET /api/view/game/<titleId>` → `view/game/<titleId>.json` (`Cache-Control: private, no-store`)
- `GET /api/view/saves` → `view/saves.json` (`Cache-Control: private, no-store`)
- `GET /api/view/img/<sha256>` serves a content-addressed image on the signed-in account's allowlist with private immutable browser caching and `Vary: Cookie`. Lists request `?thumb=v1` for a preview of a synced PNG. Game details use the original. The UI fetches private images with credentials and displays revocable object URLs so that switching accounts cannot reuse decoded pixels at an API URL. Friend images check the sharing policy on every request.

### Friends

Signed-in players can open `#/friends` from the Friends icon in the header. Players search by exact username or player number, manage incoming and sent requests, and remove friends from a player's profile. The member-only `/api/member/friends` endpoint returns player names, numbers and the relationship state for the requesting account.

### Player sync and portable profiles

The first-party console collector in `payload/` sends game and trophy records to the private archive via `/api/ps5/upload`. The server computes playtime and trophy progress from those records. The private-archive upload credential and a registered player's device binding have separate scopes.

Players can open `#/connect` to scan the PSStats TV code, enter it manually or download the native PS5 client as `psstats-connect.elf`. The current download is built from `tv_app/` and collects the profile on the console. The connection page also supports portable JSON import and export. The phone requests explicit confirmation before pairing.

The companion requests a ten-minute challenge from `POST /api/device/start`. After a signed-in player confirms the short code at `POST /api/device/approve`, the companion exchanges its private device code at `POST /api/device/poll` for a revocable upload credential. `GET /api/device/status` shows the binding. `POST /api/device/unlink` revokes it.

The website and the [v0.3.5 release](https://github.com/chongchonghaoman/psstats/releases/tag/v0.3.5) serve the same `psstats-connect.elf`. The client uses `POST /api/device/merge` and retries cumulative uploads after reconnecting. The server still accepts `/api/device/sync` from legacy clients. It derives the account from the authenticated device and keeps games and unlocked trophies from earlier uploads. A merge commits the visible profile and private cumulative counters together, so a retry cannot credit the same interval twice.

The client may also send an `X-PSStats-Timer` header containing the format version, timer status, game counts by time source and total foreground seconds. The merge endpoint works without this header. The offline replay test in [the build guide](../tv_app/BUILD.md#checks) exercises the public endpoint using a local in-memory store.

RC8 sends a snapshot of the pre-upgrade counters. The server compares these with saved history and the total already displayed on the phone. If an overlap is possible, the console lets the player confirm an amount up to the outstanding difference. The review is specific to the account and game. A player can defer it and continue syncing new sessions. Profile exports omit counters, review tickets and private diagnostics. The optional `POST /api/device/diagnostics` endpoint accepts bounded reports from paired consoles. See the [privacy notice](./privacy.html).

Players export and import their own profile through `GET` and `POST /api/member/profile`. The schema `ps5stats.profile/1` includes the collection time, display name and game statistics. The server limits each completed snapshot to 2 MiB. It retains the original archive when writing a merged revision under the player's account ID.

The display name in the UI takes precedence over the imported profile name, with the registration name as fallback. The manual override and avatar use versioned account records in the existing `ps5stats` Blob store under `accounts/public/identity/` and `accounts/public/avatars/`. Exports retain the source profile name and game records. The registration name and player number continue to work for sign-in.

## Blob Store Key Layout (`ps5stats`)

- `survey/<stamp>-<id>.json`, `meta/<stamp>-<id>.json`, `latest/survey.json` — Stage 1 survey records (preserved)
- `sync/<stamp>-<id>.json`, `latest/sync.json`, `latest/sync_meta.json`, `latest/sync_saves.json` — v1 sync manifests & pointers
- `parts/<uploadId>/<part>.bin` — temporary multi-part upload chunks
- `obj/<sha256>` & `objmeta/<sha256>.json` (`{ enc, raw, stored, at }`) — content-addressed object chunks
- `stats/usage.json` (`{ bytes, objects }`) — tracked storage usage
- `snapshots/<titleId>/<stamp>.json` — save backup snapshots (latest 3 retained per title)
- `view/summary.json`, `view/games.json`, `view/game/<titleId>.json`, `view/saves.json`, `view/icons.json` — materialized PWA views
- `accounts/public/`, `members/<id>/profiles/` and `device/v2/` hold account credentials, isolated profiles and revocable device bindings. `auth/fail/` stores scoped rate-limit counters.
- `catalog/psn-daily/<NPWR>.json` holds the most recent complete publisher trophy metadata for each game. The EdgeOne schedule runs daily at 11:30 in Asia/Shanghai, discovers sets from the filtered game library and refreshes them from PSRay. Repeated runs skip sets already updated that day and retry unsuccessful sets. The callback writes only catalogue records and `catalog/psn-daily/last-run.json`.
- The same schedule refreshes the full directory count and newest page in `catalog/reference-v1/newest.json`. Other pages and searches use the public catalogue directly. Requested reference sets are cached for 24 hours in `catalog/reference-v1/sets/`; a source outage falls back to the last complete copy. This follows the [PSRay API usage notes](https://psray.net/docs/api?lang=en).

## How Ingest Maps Fields

1. **Titles & Metadata (`lib/ingest/sessions.js`, `param.js`, `sfo.js`)**:
   - Keys games by `titleId` (`PPSA*` → `ps5`, `CUSA*` → `ps4`), dropping `NPXS*` and `PSUP*`.
   - Title name priority: `param.json` `localizedParameters` (`zh-Hans` > `zh-Hant` > `en-US` > `defaultLanguage`) → `param.sfo` `TITLE` → `app.db` `titleName` → save SFO `MAINTITLE`/`TITLE` → `titleId`.
   - Cover icon: object hash of `/user/appmeta/<TITLE>/icon0.png` (fallback `/system_data/priv/appmeta/<TITLE>/icon0.png` or save icon).
2. **Playtime & Sessions (`lib/ingest/sessions.js`)**:
   - Total playtime: `tbl_iconinfo_*.playedTimeOnConsole` (integer seconds on PS5, verified against `sl2_log.db` `fgTime` and wall-clock deltas), falling back to paired session sum if 0.
   - Sessions: pairs `ApplicationSessionStart` with `ApplicationSessionEnd` / `ApplicationSessionEndBi` / `ApplicationSessionCrash` by `appSessionId`, filtering `appCategoryType` matching `game` and non-`NPXS*`. Falls back to RtcTick µs embedded in `appSessionId` (`unix = tick / 1e6 - 62135596800`) when Start is missing. Prefers plausible `fgTime`, drops sessions `<= 0` or `> 24h`, keeps newest 200, and buckets the last 90 days on `Asia/Shanghai` (`UTC+8`) midnight boundaries.
3. **Trophies (`lib/ingest/t2pd.js`, `trop.js`, `param.js`)**:
   - Maps `titleId` ↔ `NPWR` via `npbind.dat` regex `/NPWR\d{5}_\d{2}/`, falling back to normalized title-name match. Unmatched sets are emitted as standalone entries; PS4 sets mark `supported: false` (`"PS4 奖杯暂不支持"`).
   - `TRPTITLE.DAT` (`T2PD`): verifies `0x420`-byte page SHA-256 digests (warns on mismatch without aborting), reads across `0x400`-byte virtual-stream page boundaries, parses directory tags `0x500` (definitions) and `0x800` (per-trophy state + `ts1`/`ts2` RtcTicks in `5e16..7e16`, later copy wins).
   - `tropconf.json` / `tropmeta_<lang>.json` (prefers `zh-Hans` > `zh-Hant` > `en-US` > `ja-JP`): recursively extracted tolerantly, recording raw keys in `debugKeys`. Icons mapped by trophy number (`TROP<NNN>.PNG`).
4. **Saves, Retention & GC (`lib/ingest/gc.js`)**:
   - Skips any title with `changed_during_read` files. Parses `save_sfo` via PSF LE reader (`TITLE`, `MAINTITLE`, `SUBTITLE`, `DETAIL`).
   - Retains the latest 3 `snapshots/<titleId>/<stamp>.json` per title.
   - Deletes `obj/<h>` and `objmeta/<h>.json` not referenced by any kept snapshot, `latest/sync_meta.json`, or `view/icons.json`, and decrements `stats/usage.json`.

## Testing & Local Demo

From the `server/` directory, run each test file with Node 20+:

```powershell
node --test test/upload.test.mjs
node --test test/objects.test.mjs
node --test test/ingest.test.mjs
node --test test/auth_and_view.test.mjs
node --test test/pwa.test.mjs
```

To preview the PWA UI locally without auth, serve `server/` over HTTP and open `?demo=1`.

Local preview covers are publisher artwork for Black Myth: Wukong, ASTRO's PLAYROOM and Bloodborne (credited as plain text; the app links to no publisher site). The live panel loads cover art from the player's authenticated console sync.
