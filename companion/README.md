# PSStats Connect companion client

This PS5 sync client pairs a console with a PSStats account and uploads changes to the active player's game profile. The website distributes the standalone TV client built from [tv_app/](../tv_app/) as `psstats-connect.elf`. The command-line client in [payload/](../payload/) shares the pairing protocol in `device_link.c`. It reads local playtime in member mode and also collects trophies in private archive mode.

This test build is a native PS5 application ELF (SCE ET_DYNEXEC) for environments that support packaging and launching native titles. Console installation and firmware compatibility still need testing on hardware. Before pairing, check that the console's local stats service lists the active player's games. Start the client, scan the QR code on the TV with the website's scanner or your phone camera, then sign in and confirm the displayed account.

The client reads game records from the console's stats service over loopback HTTP and uploads them through the PSStats device API over HTTPS. The TV QR carries an eight-character code that expires after ten minutes. Only the console receives the device upload credential. The client stores it per local player in its own directory, `/data/psstats-connect`. If that directory is unavailable, pairing lasts for the current run. The phone's connection page can revoke a credential. The private owner archive remains accessible directly at `/#/owner`.

The initial sync transfers the current player's visible games, playtime and linked trophy sets. While the client runs, it checks every fifteen minutes and sends changed records. It stops when another local player becomes active. Incomplete trophy sets, missing sources and empty snapshots leave the stored profile intact.

## Build and test

The build uses the Prospero compiler and the host-side native application linker from Rufidj/ps5link-sdk. Set `PS5_APP_SDK` to the native linker's source tree. From this directory in WSL run the following.

```sh
. ~/.local/share/psstats/env.sh
make OUT=../out/psstats-companion.elf
make host-test
```

The explicit `OUT` path keeps the test build in `../out/psstats-companion.elf`. The host suite covers local stats responses, uploads, player changes, device revocation and local credential storage. Launching the ELF and system browser depends on the console's firmware and homebrew environment.
