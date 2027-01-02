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

The v0.3.5 build 30505 installer accepts a signed single file at `/data/ps5_autoloader/psstats-connect.elf`. The verified internal copy enables automatic updates by default on compatible firmware. Saved preferences take priority. An unsigned local build does not establish eligibility. Builds 30503 and 30504 use a separate signed manifest.

The maintainer can package the linked output with the offline signer. Supply the signing key through its established secure input.

```sh
node tv_app/tools/sign_update.mjs --key - --version 0.3.5 --build 30505 \
  --elf out/psstats-v0.3.5.elf --embedded-elf psstats-connect.elf \
  --out psstats-connect.elf.manifest
```

The embedded receipt signs the linked ELF size and digest, version, build and firmware limits under the PSStats-Receipt-v1 prefix. Its footer is the four-byte little-endian receipt length followed by PSSTATS1. The separate channel manifest signs the entire packaged file under PSStats-Connect. It remains necessary on the update server and for older updater clients. Players installing this signed build manually need only the packaged ELF. Do not distribute the raw linker output, expose the private key or reuse a released build number.

Use `tv_app/tests/update_integration.py --defaults --host HOST --elf ELF --manifest MANIFEST --previous-manifest PREVIOUS` against loopback fixtures. Exercise older updaters with their corresponding host program and current, newer and firmware-limited signed fixtures.

Run the offline fixtures from the repository root with the host executable retained above. They require the server packages and use loopback and an in-memory account store.

```sh
python3 -B tv_app/tests/offline_clock.py tv_app/build/tv-host tv_app/build/flows.json
node server/test/offline_clock_replay.mjs "$PWD" tv_app/build/flows.json --check-gaps
```
