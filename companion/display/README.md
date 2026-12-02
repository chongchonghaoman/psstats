# PSStats TV display

This directory contains the game library, trophy detail and pairing screens for a TV-sized display. The build produces a self-contained HTML file that opens offline. The game filters, trophy icons, logo and translations come from the PSStats web app.

From the project root, build an empty display or a preview with the project's three sample games.

```sh
node companion/display/build.mjs PSStats-TV.html
node companion/display/build.mjs PSStats-TV-Preview.html --demo
```

The optional demo build uses FFmpeg to convert the project's existing game covers to PNG. The finished preview opens offline and carries its own artwork. The empty display and profile-export builds require only Node.js. The layout uses explicit cover dimensions and flex-item margins to accommodate older TV browsers.

An embedding application supplies the active player's `ps5stats.profile/1` snapshot using `window.PSStatsTV.setProfile(profile, artwork)`. `artwork` is an optional object keyed by title ID, with PNG, JPEG or WebP data URLs as values. Call `setProfile(null)` when the player signs out. For a standalone view of an existing export, build with `--profile FILE.json`. The resulting file includes the supplied player data.

`window.PSStatsTV.setPairing({ code, expiresAt })` displays an existing PSStats device challenge. `expiresAt` is a Unix timestamp in milliseconds. The display generates the QR locally and hides it at expiry. The host is responsible for obtaining the challenge and providing profile data.

Use the arrow keys to move focus, Enter to open and Escape to return. Standard-mapped browser gamepads use the D-pad or left stick, the bottom face button to open, and the right face button to return.
