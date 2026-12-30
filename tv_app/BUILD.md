# Building PSStats Connect

## 编译准备

使用 Linux 或 WSL，在仓库根目录准备下表中的三项开源依赖。目录 `survey/external/` 由本机管理，不随仓库分发。解压时去掉各压缩包的外层版本目录。交叉编译需要设置 `PS5_PAYLOAD_SDK`。仅运行主机模拟测试时可以直接执行 `sh tv_app/tests/host_test.sh`。

仓库已有 `payload/src/trust_anchors.h`，普通构建无需额外下载根证书。若自行提供 `survey/certs/*.pem`，构建工具会用这些文件生成信任列表。

## Build inputs

Use Linux or WSL with a C compiler, Python 3, Make and the [PS5 Payload SDK](https://github.com/ps5-payload-dev/sdk). `v0.3.3` was built with SDK v0.50. Set `PS5_PAYLOAD_SDK` to the SDK directory. Extract the following dependencies under the repository root, removing any versioned parent directory.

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
(cd tv_app && sha256sum -c ../out/psstats-v0.3.3.elf.sha256)
```

To run the cover round trip, keep the host executable from the first step by running that step with `TV_HOST_OUTPUT` set.

```sh
(cd server && npm ci --include=dev)
mkdir -p tv_app/build
TV_HOST_OUTPUT="$PWD/tv_app/build/tv-host" sh tv_app/tests/host_test.sh
node tv_app/tests/cover_roundtrip.mjs "$PWD/tv_app/build/tv-host"
```

The ELF stored in `server/downloads/` and the GitHub `v0.3.3` Release are the same build; building from `tv_app/` outputs to `out/psstats-v0.3.3.elf`.
