#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
TMP_DIR="/tmp/ps5_tls_smoke"
mkdir -p "$TMP_DIR/bearssl" "$TMP_DIR/root"

for f in $(find "$ROOT_DIR/survey/external/bearssl/src" -name '*.c' | sort); do
    rel="${f#$ROOT_DIR/survey/external/bearssl/src/}"
    obj="$TMP_DIR/bearssl/${rel%.c}.o"
    mkdir -p "$(dirname "$obj")"
    if [ ! -f "$obj" ]; then
        clang -O2 -w -DBR_USE_UNIX_TIME=1 -DBR_USE_URANDOM=0 -DBR_RDRAND=0 \
            -I"$ROOT_DIR/survey/external/bearssl/inc" \
            -I"$ROOT_DIR/survey/external/bearssl/src" \
            -c "$f" -o "$obj"
    fi
done

BEARSSL_OBJS=$(find "$TMP_DIR/bearssl" -name '*.o' | sort)
clang -Wall -Werror -O2 -g -DHOST_TEST \
    -I"$ROOT_DIR/payload/src" \
    -I"$ROOT_DIR/survey/external/bearssl/inc" \
    "$ROOT_DIR/tests/tls_smoke_test.c" \
    "$ROOT_DIR/payload/src/net.c" \
    "$ROOT_DIR/payload/src/config.c" \
    "$ROOT_DIR/payload/src/common.c" \
    "$ROOT_DIR/payload/src/json.c" \
    $BEARSSL_OBJS \
    -o "$TMP_DIR/tls_smoke"

PS5STATS_ROOT="$TMP_DIR/root" "$TMP_DIR/tls_smoke"
