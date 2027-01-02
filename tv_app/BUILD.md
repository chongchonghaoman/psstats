# Building PSStats Connect

## 编译准备

使用 Linux 或 WSL，在仓库根目录准备下表中的三项开源依赖。目录 `survey/external/` 由本机管理，不随仓库分发。解压时去掉各压缩包的外层版本目录。交叉编译前运行 `bash tools/setup_toolchain.sh`，再执行 `. ~/.local/share/psstats/env.sh`。脚本按提交独立安装 SDK，保留原有的 SDK 与环境文件。仅运行主机模拟测试时可以直接执行 `sh tv_app/tests/host_test.sh`。

仓库已有 `payload/src/trust_anchors.h`，普通构建无需额外下载根证书。若自行提供 `survey/certs/*.pem`，构建工具会用这些文件生成信任列表。

## Build inputs

Use Linux or WSL with Git, a C compiler, Python 3, Make and the [PS5 Payload SDK](https://github.com/ps5-payload-dev/sdk). The v0.3.3 release used SDK v0.50. The v0.3.5 build pins SDK commit `dfcd88c5b30c6afd60a8ee771e46fef23e6a6aa0`, which adds support for firmware 14.23, 14.40 and 14.42. Compatibility on individual consoles still needs testing.

Run `bash tools/setup_toolchain.sh` followed by `. ~/.local/share/psstats/env.sh`. Each SDK revision lives under `~/.local/share/psstats/sdk/`. Existing SDK installations and `~/ps5stats-env.sh` are left untouched. Use a clean build directory when switching SDKs. Extract the following dependencies under the repository root, removing any versioned parent directory.

| Dependency | Required files in this checkout |
| --- | --- |
| [BearSSL 0.6](https://www.bearssl.org/bearssl-0.6.tar.gz) | `survey/external/bearssl/inc/` and `survey/external/bearssl/src/` |
| [SQLite 3.50.4 amalgamation](https://www.sqlite.org/2025/sqlite-amalgamation-3500400.zip) | `survey/external/sqlite/sqlite3.c` and `sqlite3.h` |
| [miniz 3.0.2 amalgamation](https://github.com/richgel999/miniz/releases/download/3.0.2/miniz-3.0.2.zip) | `survey/external/miniz/miniz.c` and `miniz.h` |

The image codecs are included under [vendor/stb](vendor/stb/README.md). The checked-in `payload/src/trust_anchors.h` is used unless you provide your own public CA certificates in `survey/certs/*.pem`.

## Checks

Run from the repository root. Host tests use synthetic fixtures and local servers. They do not require a console. The optional cover test uses Node.js 20 or later and the server dependencies.

```sh
sh tv_app/tests/host_test.sh
make -C tv_app all
(cd tv_app && sha256sum -c ../out/psstats-v0.3.5.elf.sha256)
```

To run the cover round trip, keep the host executable from the first step by running that step with `TV_HOST_OUTPUT` set.

```sh
(cd server && npm ci --include=dev)
mkdir -p tv_app/build
TV_HOST_OUTPUT="$PWD/tv_app/build/tv-host" sh tv_app/tests/host_test.sh
node tv_app/tests/cover_roundtrip.mjs "$PWD/tv_app/build/tv-host"
```

The cover test uploads a localized icon to a local instance of the repository handlers using an in-memory store. If the server supports single uploads only, the batch and retry tests use a local protocol fixture. Use `--compat` to test single uploads separately.

Build 30503 of v0.3.5 defaults to automatic updates for a verified internal pair on compatible firmware. Build 30501 required opt-in. Both honor saved settings. The default build writes `out/psstats-v0.3.5.elf`. Debug paths, compiler flags and the SDK affect binary checksums. Generate a matching signed manifest for the exact output file. The published signed manifest is in `server/downloads/psstats-connect.elf.manifest`. Only the release maintainer can sign for this channel. Keep the private key offline. Never deploy a key or replace the binary under an existing build number. The integration test in `tv_app/tests/update_integration.py` uses a loopback server. Test the current host with `--defaults --host HOST --elf ELF --manifest MANIFEST --previous-manifest PREVIOUS`. For upgrade scenarios use a host compiled with the earlier build number and signed current, newer and firmware-limited fixtures.

Run the offline fixtures from the repository root with the host executable retained above. They require the server packages and use loopback and an in-memory account store.

```sh
python3 -B tv_app/tests/offline_clock.py tv_app/build/tv-host tv_app/build/flows.json
node server/test/offline_clock_replay.mjs "$PWD" tv_app/build/flows.json --check-gaps
```
