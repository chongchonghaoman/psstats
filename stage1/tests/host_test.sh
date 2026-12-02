#!/bin/sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
STAGE1_DIR="$(dirname -- "$SCRIPT_DIR")"
HOST_CC="${HOST_CC:-cc}"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

python3 "$STAGE1_DIR/tools/gen_assets.py" \
    "$STAGE1_DIR/web/index.html" \
    "$STAGE1_DIR/../server/icons/icon-192.png" \
    "$STAGE1_DIR/../server/icons/icon-512.png" \
    "0.1.1-stage1" \
    "$TMP_DIR/stage1_assets.h"

"$HOST_CC" -std=c11 -D_DEFAULT_SOURCE -Wall -Wextra -Werror -O2 -DHOST_TEST -pthread \
    -I"$STAGE1_DIR/src" -I"$TMP_DIR" \
    "$STAGE1_DIR/src/main.c" \
    "$STAGE1_DIR/src/httpd.c" \
    "$STAGE1_DIR/src/notify.c" \
    "$STAGE1_DIR/src/tile.c" \
    -o "$TMP_DIR/stage1-host"

PORT=18788
ROOT_DIR="$TMP_DIR/root"
mkdir -p "$ROOT_DIR"

PS5STATS_ROOT="$ROOT_DIR" \
PS5STATS_HTTP_PORT="$PORT" \
PS5STATS_HTTP_TIMEOUT=15 \
PS5STATS_NO_BROWSER=1 \
"$TMP_DIR/stage1-host" > "$TMP_DIR/stdout.log" 2>&1 &
PID=$!

# Wait for HTTP server ready
i=0
while [ "$i" -lt 40 ]; do
    if python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:$PORT/health', timeout=1).read()" >/dev/null 2>&1; then
        break
    fi
    sleep 0.1
    i=$((i + 1))
done

python3 - "$PORT" "$STAGE1_DIR/../server/icons/icon-192.png" "$STAGE1_DIR/../server/icons/icon-512.png" "$ROOT_DIR" <<'PY'
import hashlib
import json
import pathlib
import sys
import urllib.request

port = int(sys.argv[1])
icon_192_path = pathlib.Path(sys.argv[2])
icon_512_path = pathlib.Path(sys.argv[3])
root_dir = pathlib.Path(sys.argv[4])
base = f"http://127.0.0.1:{port}"

html = urllib.request.urlopen(f"{base}/", timeout=2).read().decode("utf-8")
assert "PSStats" in html
assert "0.1.1-stage1" in html
assert "data:image/png;base64," in html

icon = urllib.request.urlopen(f"{base}/icon.png", timeout=2).read()
assert hashlib.sha256(icon).hexdigest() == hashlib.sha256(icon_192_path.read_bytes()).hexdigest()

health = json.loads(urllib.request.urlopen(f"{base}/health", timeout=2).read().decode("utf-8"))
assert health["app"] == "psstats"
assert health["stage"] == 1
assert health["version"] == "0.1.1-stage1"
assert health["port"] == port
assert health["browser_rc"] == 0
assert health["tile_rc"] == 0
assert health["tile_id"] == "PSST00001"

tile_dir = root_dir / "user" / "app" / "PSST00001" / "sce_sys"
param = json.loads((tile_dir / "param.json").read_text(encoding="utf-8"))
assert param["titleId"] == "PSST00001"
assert param["applicationCategoryType"] == 65536
assert param["deeplinkUri"] == f"http://127.0.0.1:{port}/"
assert param["localizedParameters"]["en-US"]["titleName"] == "PSStats"
assert hashlib.sha256((tile_dir / "icon0.png").read_bytes()).hexdigest() == hashlib.sha256(icon_512_path.read_bytes()).hexdigest()

log_txt = urllib.request.urlopen(f"{base}/log", timeout=2).read().decode("utf-8")
assert "psstats stage1 0.1.1-stage1 starting" in log_txt
assert (root_dir / "data" / "ps5stats" / "stage1.log").is_file()
PY

# Launch a second instance on the same port to verify automatic handover
PS5STATS_ROOT="$ROOT_DIR" \
PS5STATS_HTTP_PORT="$PORT" \
PS5STATS_HTTP_TIMEOUT=15 \
PS5STATS_NO_BROWSER=1 \
"$TMP_DIR/stage1-host" > "$TMP_DIR/stdout2.log" 2>&1 &
PID2=$!

i=0
while [ "$i" -lt 40 ]; do
    NEW_PID="$(python3 - "$PORT" <<'PY' 2>/dev/null || true
import json, sys, urllib.request
d = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{sys.argv[1]}/health", timeout=1).read())
print(d["pid"])
PY
)"
    if [ -n "$NEW_PID" ] && [ "$NEW_PID" != "$PID" ]; then
        break
    fi
    sleep 0.1
    i=$((i + 1))
done

python3 - "$PORT" "$PID2" <<'PY'
import json, sys, urllib.request
port = int(sys.argv[1])
pid2 = int(sys.argv[2])
base = f"http://127.0.0.1:{port}"
health = json.loads(urllib.request.urlopen(f"{base}/health", timeout=2).read().decode("utf-8"))
assert health["pid"] == pid2
assert health["tile_rc"] == 0
quit_resp = json.loads(urllib.request.urlopen(f"{base}/quit", timeout=2).read().decode("utf-8"))
assert quit_resp["ok"] is True
assert quit_resp["stopping"] is True
PY

wait "$PID"
wait "$PID2"
echo "stage1 host_test OK"
