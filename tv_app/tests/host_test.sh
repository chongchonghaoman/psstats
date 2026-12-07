#!/bin/sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
TV_DIR="$(dirname -- "$SCRIPT_DIR")"
REPO_DIR="$(dirname -- "$TV_DIR")"
HOST_CC="${HOST_CC:-cc}"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

version=$(awk '/^#define PSSTATS_TV_VERSION / {gsub(/"/,"",$3); print $3}' "$TV_DIR/src/tv_app.h")
python3 "$TV_DIR/tools/gen_assets.py" "$REPO_DIR" "$version" "$TMP_DIR/tv_assets.h"
python3 "$REPO_DIR/tools/gen_trust_anchors.py" "$REPO_DIR/survey/certs" "$REPO_DIR/payload/src/trust_anchors.h"

BEARSSL_SRCS="$(find "$REPO_DIR/survey/external/bearssl/src" -name '*.c' | sort)"

mkdir -p "$TMP_DIR/obj"
"$HOST_CC" -O2 -w -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_DEFAULT_MEMSTATUS=0 -DSQLITE_OMIT_WAL=0 -DSQLITE_TEMP_STORE=3 \
    -c "$REPO_DIR/survey/external/sqlite/sqlite3.c" -o "$TMP_DIR/obj/sqlite3.o"
"$HOST_CC" -O2 -w -I"$REPO_DIR/companion/vendor/cjson" \
    -c "$REPO_DIR/companion/vendor/cjson/cJSON.c" -o "$TMP_DIR/obj/cJSON.o"

BEARSSL_OBJS=""
for s in $BEARSSL_SRCS; do
    b="$(echo "$s" | sed 's/[^A-Za-z0-9_]/_/g').o"
    "$HOST_CC" -O2 -w -DBR_USE_UNIX_TIME=1 -DBR_USE_URANDOM=0 -DBR_RDRAND=0 \
        -I"$REPO_DIR/survey/external/bearssl/inc" -I"$REPO_DIR/survey/external/bearssl/src" \
        -c "$s" -o "$TMP_DIR/obj/$b"
    BEARSSL_OBJS="$BEARSSL_OBJS $TMP_DIR/obj/$b"
done

# Advance only the mock process's monotonic clock past the old 30-minute limit.
cat > "$TMP_DIR/clock.c" <<'C'
#include <stdlib.h>
#include <time.h>
#include <unistd.h>
int __real_clock_gettime(clockid_t id, struct timespec *ts);
int __wrap_clock_gettime(clockid_t id, struct timespec *ts) {
    int rc = __real_clock_gettime(id, ts);
    const char *marker = getenv("PS5STATS_TEST_CLOCK_MARKER");
    if (rc == 0 && id == CLOCK_MONOTONIC && marker && access(marker, F_OK) == 0)
        ts->tv_sec += 31 * 60;
    return rc;
}
C
"$HOST_CC" -std=c11 -D_DEFAULT_SOURCE -Wall -Wextra -Werror -O2 -DHOST_TEST -DSYNC_INTERVAL_SEC=2 -pthread \
    "$TMP_DIR/clock.c" -Wl,--wrap=clock_gettime \
    -I"$TV_DIR/src" -I"$TMP_DIR" -I"$REPO_DIR/payload/src" \
    -I"$REPO_DIR/survey/external/bearssl/inc" -I"$REPO_DIR/survey/external/sqlite" -I"$REPO_DIR/companion/vendor/cjson" \
    "$TV_DIR/src/main.c" \
    "$TV_DIR/src/tv_common.c" \
    "$TV_DIR/src/collector.c" \
    "$TV_DIR/src/cloud_sync.c" \
    "$TV_DIR/src/tile.c" \
    "$TV_DIR/src/httpd.c" \
    "$REPO_DIR/payload/src/net.c" \
    "$REPO_DIR/payload/src/config.c" \
    "$REPO_DIR/payload/src/json.c" \
    "$TMP_DIR/obj/sqlite3.o" \
    "$TMP_DIR/obj/cJSON.o" \
    $BEARSSL_OBJS \
    -o "$TMP_DIR/tv-host"

ROOT_DIR="$TMP_DIR/root"
python3 "$REPO_DIR/tests/make_v1_fixtures.py" "$ROOT_DIR"

# Also test real PS5 decimal iconinfo table (0513995993 == 0x1ea2f4d9) & trophy2/npbind.dat
python3 - "$ROOT_DIR" <<'PY'
import os, pathlib, shutil, sqlite3, sys
root = pathlib.Path(sys.argv[1])
db = sqlite3.connect(str(root / "system_data/priv/mms/app.db"))
rows = db.execute("SELECT titleId, titleName, playedTimeOnConsole, lastAccessTime FROM tbl_iconinfo_1ea2f4d9").fetchall()
db.execute("DROP TABLE tbl_iconinfo_1ea2f4d9")
db.execute("""
    CREATE TABLE tbl_iconinfo_0513995993 (
        titleId TEXT,
        titleName TEXT,
        playedTimeOnConsole INTEGER,
        lastPlayedDateOnConsole TEXT,
        lastAccessTime TEXT
    )
""")
for tid, nm, sec, lp in rows:
    db.execute("INSERT INTO tbl_iconinfo_0513995993 VALUES (?, ?, ?, ?, ?)", (tid, nm, sec, lp, lp))
db.commit()
db.close()

t2 = root / "system_data/priv/appmeta/PPSA21567/trophy2"
t2.mkdir(parents=True, exist_ok=True)
shutil.move(str(root / "system_data/priv/appmeta/PPSA21567/npbind.dat"), str(t2 / "npbind.dat"))
PY

MOCK_PORT=19789
HTTP_PORT=18789
SYNC_CAPTURE="$TMP_DIR/synced.json"
COVERS_DIR="$TMP_DIR/covers"
mkdir -p "$COVERS_DIR"

python3 - "$MOCK_PORT" "$SYNC_CAPTURE" "$COVERS_DIR" > "$TMP_DIR/mock.log" 2>&1 <<'PY' &
import hashlib, http.server, json, pathlib, sys

port = int(sys.argv[1])
out_path = pathlib.Path(sys.argv[2])
covers_dir = pathlib.Path(sys.argv[3])
state = {"polls": 0}

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def do_POST(self):
        ln = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(ln)
        if self.path == "/api/device/start":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({
                "ok": True,
                "deviceCode": "a" * 64,
                "userCode": "ABCD2345",
                "verificationUrl": "https://ps.metrolabs.mobi/#/connect/ABCD2345",
                "expiresIn": 600,
                "interval": 1,
            }).encode())
        elif self.path == "/api/device/poll":
            state["polls"] += 1
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            tok = "psd2." + ("b" * 32) + "." + ("c" * 64)
            self.wfile.write(json.dumps({"ok": True, "token": tok}).encode())
        elif self.path == "/api/device/sync":
            assert self.headers.get("Authorization") == "Bearer psd2." + ("b" * 32) + "." + ("c" * 64)
            out_path.write_bytes(body)
            data = json.loads(body.decode("utf-8"))
            playtime = next(g["playtimeSec"] for g in data["games"] if g["titleId"] == "PPSA21567")
            with out_path.with_suffix(".uploads").open("a", encoding="ascii") as uploads:
                print(playtime, file=uploads)
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"ok": True, "capturedAt": data["capturedAt"], "games": len(data["games"])}).encode())
        elif self.path == "/api/device/cover/check":
            assert self.headers.get("Authorization") == "Bearer psd2." + ("b" * 32) + "." + ("c" * 64)
            req_data = json.loads(body.decode("utf-8"))
            missing = [item["titleId"] for item in req_data.get("covers", [])]
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"ok": True, "missing": missing}).encode())
        elif self.path == "/api/device/cover":
            assert self.headers.get("Authorization") == "Bearer psd2." + ("b" * 32) + "." + ("c" * 64)
            tid = self.headers.get("X-Ps5stats-Title-Id")
            h = self.headers.get("X-Object-Sha256")
            assert tid and h == hashlib.sha256(body).hexdigest()
            (covers_dir / f"{tid}.bin").write_bytes(body)
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"ok": True, "titleId": tid, "sha256": h}).encode())
        else:
            self.send_response(404)
            self.end_headers()

http.server.HTTPServer(("127.0.0.1", port), Handler).serve_forever()
PY
MOCK_PID=$!
trap 'kill "$MOCK_PID" 2>/dev/null || true; rm -rf "$TMP_DIR"' EXIT

sleep 0.3

export PS5STATS_ROOT="$ROOT_DIR" PS5STATS_HTTP_PORT="$HTTP_PORT"
export PS5STATS_PLAYER_TEST_PORT="$MOCK_PORT" PS5STATS_NO_BROWSER=1
export PS5STATS_TEST_CLOCK_MARKER="$ROOT_DIR/advance-clock"
"$TMP_DIR/tv-host" > "$TMP_DIR/tv.log" 2>&1 &
TV_PID=$!
trap 'kill "$TV_PID" "$MOCK_PID" 2>/dev/null || true; rm -rf "$TMP_DIR"' EXIT

i=0
while [ "$i" -lt 40 ]; do
    if python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:$HTTP_PORT/health', timeout=1).read()" >/dev/null 2>&1; then
        break
    fi
    sleep 0.1
    i=$((i + 1))
done

python3 - "$HTTP_PORT" "$ROOT_DIR" "$SYNC_CAPTURE" "$COVERS_DIR" "$REPO_DIR/server/icons/icon-512.png" <<'PY'
import hashlib, json, pathlib, sqlite3, sys, time, urllib.request

port = int(sys.argv[1])
root = pathlib.Path(sys.argv[2])
synced_file = pathlib.Path(sys.argv[3])
covers_dir = pathlib.Path(sys.argv[4])
icon_512 = pathlib.Path(sys.argv[5])
base = f"http://127.0.0.1:{port}"

html = urllib.request.urlopen(f"{base}/", timeout=2).read().decode("utf-8")
assert '/app.css' in html and '/app.js' in html
css = urllib.request.urlopen(f"{base}/app.css", timeout=2).read().decode("utf-8")
assert '.sync-panel' in css
js = urllib.request.urlopen(f"{base}/app.js", timeout=2).read().decode("utf-8")
assert 'startDisplay' in js and 'makeLibrary' in js

state = json.loads(urllib.request.urlopen(f"{base}/api/state", timeout=2).read().decode("utf-8"))
assert state["version"] == "0.3.0"
prof = state["profile"]
assert prof["schema"] == "ps5stats.profile/1"
assert prof["profileName"] == "JimTest"
wukong = next(g for g in prof["games"] if g["titleId"] == "PPSA21567")
assert wukong["trophies"]["supported"] is True
assert wukong["trophies"]["earned"] == 1
assert wukong["trophies"]["counts"]["platinum"] == 1
assert wukong["trophies"]["list"][0]["name"] == "全成就"
assert state["artwork"]["PPSA21567"] == "/api/cover/PPSA21567"

cov = urllib.request.urlopen(f"{base}/api/cover/PPSA21567", timeout=2).read()
assert cov == (root / "user/appmeta/PPSA21567/icon0.png").read_bytes()

# Start pairing
req = urllib.request.Request(f"{base}/api/pair/start", data=b"{}", headers={"Content-Type": "application/json"}, method="POST")
pair_res = json.loads(urllib.request.urlopen(req, timeout=3).read().decode("utf-8"))
assert pair_res["ok"] is True and pair_res["code"] == "ABCD2345"

# Wait for poll + full profile sync + cover upload
cover_out = covers_dir / "PPSA21567.bin"
for _ in range(50):
    st = json.loads(urllib.request.urlopen(f"{base}/api/state", timeout=2).read().decode("utf-8"))
    if st["sync"]["linked"] and synced_file.is_file() and cover_out.is_file():
        break
    time.sleep(0.2)

st = json.loads(urllib.request.urlopen(f"{base}/api/state", timeout=2).read().decode("utf-8"))
assert st["sync"]["linked"] is True
assert st["sync"]["lastSyncGames"] >= 1
synced = json.loads(synced_file.read_text(encoding="utf-8"))
assert synced["schema"] == "ps5stats.profile/1"
assert any(g["titleId"] == "PPSA21567" and g["trophies"]["earned"] == 1 for g in synced["games"])
assert cover_out.is_file() and cover_out.read_bytes() == (root / "user/appmeta/PPSA21567/icon0.png").read_bytes()

# Let the automatic timer rescan identical data, then change one game's playtime.
def wait_for(check):
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        if check():
            return
        time.sleep(0.1)
    raise AssertionError("timed out waiting for the automatic sync")

def current_capture():
    with urllib.request.urlopen(f"{base}/api/state", timeout=2) as response:
        return json.load(response)["profile"]["capturedAt"]

wait_for(lambda: current_capture() != synced["capturedAt"])
(root / "advance-clock").touch()
original_time = next(g["playtimeSec"] for g in synced["games"] if g["titleId"] == "PPSA21567")
with sqlite3.connect(root / "system_data/priv/mms/app.db") as db:
    db.execute("UPDATE tbl_iconinfo_0513995993 SET playedTimeOnConsole = ? WHERE titleId = ?",
               (original_time + 60, "PPSA21567"))
uploads = synced_file.with_suffix(".uploads")
wait_for(lambda: str(original_time + 60) in uploads.read_text().splitlines())
assert uploads.read_text().splitlines() == [str(original_time), str(original_time + 60)]

# An account switch must not upload the new player's snapshot with the old token.
home_dir = root / "user/home"
user_dir = home_dir / "1ea2f4d9"
other_dir = home_dir / "1ea2f4da"
user_dir.rename(other_dir)
with sqlite3.connect(root / "system_data/priv/mms/app.db") as db:
    db.execute("ALTER TABLE tbl_iconinfo_0513995993 RENAME TO tbl_iconinfo_0513995994")
    db.execute("UPDATE tbl_iconinfo_0513995994 SET playedTimeOnConsole = 17")
prior_capture = current_capture()
wait_for(lambda: current_capture() != prior_capture)
assert uploads.read_text().splitlines() == [str(original_time), str(original_time + 60)]
other_dir.rename(user_dir)
with sqlite3.connect(root / "system_data/priv/mms/app.db") as db:
    db.execute("ALTER TABLE tbl_iconinfo_0513995994 RENAME TO tbl_iconinfo_0513995993")

# Verify tile files
tile_dir = root / "user/app/PSST00001/sce_sys"
assert hashlib.sha256((tile_dir / "icon0.png").read_bytes()).hexdigest() == hashlib.sha256(icon_512.read_bytes()).hexdigest()

assert json.load(urllib.request.urlopen(f"{base}/quit", timeout=2))["ok"]
PY

wait "$TV_PID"
"$TMP_DIR/tv-host" >> "$TMP_DIR/tv.log" 2>&1 &
TV_PID=$!
python3 - "$HTTP_PORT" "$SYNC_CAPTURE" <<'PY'
import json, pathlib, sys, time, urllib.request
base = "http://127.0.0.1:" + sys.argv[1]
uploads = pathlib.Path(sys.argv[2]).with_suffix(".uploads")
for _ in range(100):
    if len(uploads.read_text().splitlines()) >= 3:
        break
    time.sleep(0.1)
assert len(uploads.read_text().splitlines()) == 3, "saved pairing did not sync at startup"
health = json.load(urllib.request.urlopen(f"{base}/health", timeout=2))
assert health["linked"] and health["version"] == "0.3.0" and health["browser_rc"] == -1

# Unlink
req_u = urllib.request.Request(f"{base}/api/pair/unlink", data=b"{}", headers={"Content-Type": "application/json"}, method="POST")
assert json.loads(urllib.request.urlopen(req_u, timeout=2).read().decode("utf-8"))["ok"] is True
st2 = json.loads(urllib.request.urlopen(f"{base}/api/state", timeout=2).read().decode("utf-8"))
assert st2["sync"]["linked"] is False

# Quit
q = json.loads(urllib.request.urlopen(f"{base}/quit", timeout=2).read().decode("utf-8"))
assert q["ok"] is True
PY

wait "$TV_PID"
echo "tv_app host_test OK"
