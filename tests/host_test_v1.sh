#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.local/bin:$PATH"

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
TMP_DIR="$(mktemp -d /tmp/ps5stats_v1_test.XXXXXX)"
cleanup() {
    python3 -c 'import shutil, sys; shutil.rmtree(sys.argv[1], ignore_errors=True)' "$TMP_DIR"
}
trap cleanup EXIT

mkdir -p "$TMP_DIR/vendor/bearssl" "$TMP_DIR/unit_root" "$TMP_DIR/fake_root" "$TMP_DIR/store"

# 1. Build vendored libraries for host once in TMP_DIR
for f in $(find "$ROOT_DIR/survey/external/bearssl/src" -name '*.c' | sort); do
    rel="${f#$ROOT_DIR/survey/external/bearssl/src/}"
    obj="$TMP_DIR/vendor/bearssl/${rel%.c}.o"
    mkdir -p "$(dirname "$obj")"
    clang -O2 -w -DBR_USE_UNIX_TIME=1 -DBR_USE_URANDOM=0 -DBR_RDRAND=0 \
        -I"$ROOT_DIR/survey/external/bearssl/inc" \
        -I"$ROOT_DIR/survey/external/bearssl/src" \
        -c "$f" -o "$obj"
done

clang -O2 -w -DMINIZ_NO_ARCHIVE_APIS -DMINIZ_NO_STDIO -DMINIZ_NO_TIME \
    -I"$ROOT_DIR/survey/external/miniz" \
    -c "$ROOT_DIR/survey/external/miniz/miniz.c" -o "$TMP_DIR/vendor/miniz.o"

clang -O2 -w -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION \
    -DSQLITE_DEFAULT_MEMSTATUS=0 -DSQLITE_OMIT_WAL=0 -DSQLITE_TEMP_STORE=3 \
    -c "$ROOT_DIR/survey/external/sqlite/sqlite3.c" -o "$TMP_DIR/vendor/sqlite3.o"

BEARSSL_OBJS=$(find "$TMP_DIR/vendor/bearssl" -name '*.o' | sort)

# 2. Build and run v1 unit tests
UNIT_BIN="$TMP_DIR/v1_unit_test"
clang -Wall -Werror -O2 -g -DHOST_TEST \
    -I"$ROOT_DIR/payload/src" \
    -I"$ROOT_DIR/survey/external/bearssl/inc" \
    -I"$ROOT_DIR/survey/external/miniz" \
    "$ROOT_DIR/tests/v1_unit_test.c" \
    "$ROOT_DIR/payload/src/common.c" \
    "$ROOT_DIR/payload/src/json.c" \
    "$ROOT_DIR/payload/src/config.c" \
    "$ROOT_DIR/payload/src/net.c" \
    "$ROOT_DIR/payload/src/state.c" \
    "$ROOT_DIR/payload/src/objects.c" \
    $BEARSSL_OBJS \
    "$TMP_DIR/vendor/miniz.o" \
    -o "$UNIT_BIN"

PS5STATS_ROOT="$TMP_DIR/unit_root" "$UNIT_BIN"

# 3. Build host binary of full v1 payload
HOST_BIN="$TMP_DIR/ps5stats_v1_host"
clang -Wall -Werror -O2 -g -DHOST_TEST \
    -I"$ROOT_DIR/payload/src" \
    -I"$ROOT_DIR/survey/external/bearssl/inc" \
    -I"$ROOT_DIR/survey/external/miniz" \
    -I"$ROOT_DIR/survey/external/sqlite" \
    "$ROOT_DIR/payload/src/main.c" \
    "$ROOT_DIR/payload/src/player_sync.c" \
    "$ROOT_DIR/payload/src/player_playtime.c" \
    "$ROOT_DIR/companion/device_link.c" \
    "$ROOT_DIR/companion/vendor/cjson/cJSON.c" \
    "$ROOT_DIR/payload/src/common.c" \
    "$ROOT_DIR/payload/src/json.c" \
    "$ROOT_DIR/payload/src/notify.c" \
    "$ROOT_DIR/payload/src/config.c" \
    "$ROOT_DIR/payload/src/net.c" \
    "$ROOT_DIR/payload/src/state.c" \
    "$ROOT_DIR/payload/src/objects.c" \
    "$ROOT_DIR/payload/src/manifest.c" \
    "$ROOT_DIR/payload/src/collect_db.c" \
    "$ROOT_DIR/payload/src/collect_meta.c" \
    "$ROOT_DIR/payload/src/collect_saves.c" \
    "$ROOT_DIR/payload/src/httpd.c" \
    $BEARSSL_OBJS \
    "$TMP_DIR/vendor/miniz.o" \
    "$TMP_DIR/vendor/sqlite3.o" \
    -o "$HOST_BIN"

# 4. Generate synthetic v1 fixtures
FAKE="$TMP_DIR/fake_root"
python3 "$ROOT_DIR/tests/make_v1_fixtures.py" "$FAKE"

BEFORE_HASH="$(cd "$FAKE" && find user system_data -printf '%p %y %s %T@\n' | LC_ALL=C sort | sha256sum)"

# 5. Run mock_server.mjs + host payload e2e (Run 1 with live httpd, Run 2 dedup check)
python3 - "$HOST_BIN" "$FAKE" "$TMP_DIR/store" "$ROOT_DIR/tests/mock_server.mjs" <<'PY'
import hashlib
import json
import os
import subprocess
import sys
import time
import urllib.request

host_bin, fake_root, store_dir, mock_js = sys.argv[1:5]
token = "e2e_secret_token_0123456789abcdef0123456789abcdef0123456789abcdef"

mock_proc = subprocess.Popen(
    ["node", mock_js, "--port", "0", "--store", store_dir, "--token", token],
    stdout=subprocess.PIPE,
    stderr=subprocess.STDOUT,
    text=True,
)
try:
    line = mock_proc.stdout.readline().strip()
    assert line.startswith("MOCK_READY "), f"unexpected mock output: {line!r}"
    mock_port = int(line.split()[1])

    cfg_dir = os.path.join(fake_root, "data", "ps5stats")
    os.makedirs(cfg_dir, exist_ok=True)
    with open(os.path.join(cfg_dir, "upload.json"), "w", encoding="utf-8") as f:
        json.dump(
            {
                "url": f"http://127.0.0.1:{mock_port}/api/ps5/upload",
                "token": token,
                "insecure_tls": False,
                "retries": 2,
                "timeout_sec": 10,
                "chunk_bytes": 4194304,
                "backup_saves": True,
                "save_budget_mb": 700,
                "exclude_titles": ["PPSA99999"],
                "local_http": True,
            },
            f,
        )

    # Run 1: with live local HTTP server (/status, /log, /quit)
    env = os.environ.copy()
    env["PS5STATS_ROOT"] = fake_root
    env["PS5STATS_HTTP_PORT"] = "18865"
    env["PS5STATS_HTTP_TIMEOUT"] = "30"

    proc = subprocess.Popen([host_bin], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try:
        base = "http://127.0.0.1:18865"
        status_doc = None
        for _ in range(100):
            try:
                with urllib.request.urlopen(f"{base}/status", timeout=1) as resp:
                    assert resp.status == 200
                    status_doc = json.loads(resp.read().decode("utf-8"))
                    break
            except Exception:
                time.sleep(0.05)
        else:
            raise RuntimeError("local httpd did not start on 18865")

        assert status_doc["ok"] is True, status_doc
        assert status_doc["tls"] == "pinned"
        assert status_doc["games"] == 3
        assert status_doc["uploaded_bytes"] > 0

        with urllib.request.urlopen(f"{base}/log", timeout=2) as resp:
            assert resp.status == 200
            log_text = resp.read().decode("utf-8")
            assert token not in log_text, "token leaked in /log!"

        with urllib.request.urlopen(f"{base}/quit", timeout=2) as resp:
            assert resp.status == 200
            assert resp.read().decode("utf-8").strip() == "bye"

        assert proc.wait(timeout=5) == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()

    # Validate disk outputs in /data/ps5stats/
    data_files = sorted(os.listdir(cfg_dir))
    assert set(data_files) == {"last_sync.json", "ps5stats.log", "state.json", "upload.json"}, data_files

    with open(os.path.join(cfg_dir, "ps5stats.log"), "r", encoding="utf-8") as f:
        assert token not in f.read(), "token leaked in ps5stats.log!"

    with open(os.path.join(cfg_dir, "state.json"), "r", encoding="utf-8") as f:
        state_doc = json.load(f)
    assert len(state_doc["files"]) > 0
    assert len(state_doc["uploaded"]) > 0

    # Validate manifests stored by mock_server.mjs
    meta_manifest = json.load(open(os.path.join(store_dir, "manifests", "meta.json"), encoding="utf-8"))
    saves_manifest = json.load(open(os.path.join(store_dir, "manifests", "saves.json"), encoding="utf-8"))

    assert meta_manifest["schema"] == "ps5stats.sync/1"
    assert meta_manifest["phase"] == "meta"
    assert meta_manifest["users"] == [{"uid": "1ea2f4d9", "name": "JimTest"}]

    meta_paths = {f["path"] for f in meta_manifest["files"]}
    assert "virtual:app_db.json" in meta_paths
    assert "virtual:sessions.json" in meta_paths
    assert "/user/appmeta/PPSA21567/param.json" in meta_paths
    assert "/user/appmeta/PPSA21567/icon0.png" in meta_paths
    assert "/system_data/priv/appmeta/CUSA08392/param.sfo" in meta_paths
    assert "/system_data/priv/appmeta/CUSA08392/npbind.dat" in meta_paths
    assert "/user/home/1ea2f4d9/trophy2/nobackup/data/NPWR24170_00/TRPTITLE.DAT" in meta_paths
    assert "/user/home/1ea2f4d9/trophy/data/NPWR13872_00/" in meta_paths

    # Forbidden & skipped files must NEVER be present
    all_paths_str = "\n".join(meta_paths | {f["path"] for f in saves_manifest["files"]})
    for forbidden in ["sealedkey", "trophy.img", "auth.dat", "config.dat", "/system_data/priv/home", "NPXS40037", "PPSA99999", "sce_bu_", "_tmp_", "for_cloud"]:
        assert forbidden not in all_paths_str, f"forbidden path appeared: {forbidden}"

    # UCP checks
    ucp_entries_24170 = {f.get("entry") for f in meta_manifest["files"] if f.get("npwr") == "NPWR24170_00" and f.get("entry")}
    assert {"tropconf.json", "tropmeta_zh-Hans.json", "tropmeta_en-US.json", "icon0.png", "TROP000.PNG", "TROP001.PNG"}.issubset(ucp_entries_24170)
    assert "tropmeta_fr-FR.json" not in ucp_entries_24170
    assert "NPWR24170_00" in meta_manifest["ucp_toc"]
    assert len(meta_manifest["ucp_toc"]["NPWR24170_00"]) == 7

    bad_ucp = [f for f in meta_manifest["files"] if f.get("npwr") == "NPWR99999_00"]
    assert len(bad_ucp) == 1 and bad_ucp[0]["status"] == "error"

    ucp_entries_88888 = {f.get("entry") for f in meta_manifest["files"] if f.get("npwr") == "NPWR88888_00" and f.get("entry")}
    assert "tropmeta_ko-KR.json" in ucp_entries_88888
    assert "TROP000.PNG" in ucp_entries_88888
    assert "TROP001.PNG" not in ucp_entries_88888
    assert any(s["item"] == "NPWR88888_00/TROP001.PNG" and s["reason"] == "ucp_png_cap" for s in meta_manifest["skipped"])

    # Reconstruct virtual:app_db.json and virtual:sessions.json from obj store
    def read_obj_file(entry):
        parts = []
        for ch in entry["chunks"]:
            if ch["z"]:
                parts.append(b"\x00" * ch["n"])
            else:
                with open(os.path.join(store_dir, "obj", ch["h"]), "rb") as of:
                    parts.append(of.read())
        return b"".join(parts)

    app_db_entry = [f for f in meta_manifest["files"] if f["path"] == "virtual:app_db.json"][0]
    app_db_doc = json.loads(read_obj_file(app_db_entry).decode("utf-8"))
    assert "tbl_contentinfo" in app_db_doc["tables"]
    assert "tbl_iconinfo_1ea2f4d9" in app_db_doc["tables"]
    assert len(app_db_doc["tables"]["tbl_contentinfo"]) == 4

    sess_entry = [f for f in meta_manifest["files"] if f["path"] == "virtual:sessions.json"][0]
    sess_doc = json.loads(read_obj_file(sess_entry).decode("utf-8"))
    assert len(sess_doc["rows"]) == 4
    assert all(r["event_id"] != "SystemBoot" for r in sess_doc["rows"])

    # Saves sparse zero-chunk verification
    sparse_entry = [f for f in saves_manifest["files"] if f["path"].endswith("sdimg_sce_sdmemory")][0]
    assert len(sparse_entry["chunks"]) == 2
    assert sparse_entry["chunks"][0]["z"] == 0
    assert sparse_entry["chunks"][1]["z"] == 1
    zero_hash = sparse_entry["chunks"][1]["h"]
    assert not os.path.exists(os.path.join(store_dir, "obj", zero_hash)), "zero chunk must NOT be uploaded!"

    # Saves ordering: PPSA21567 (2026-11-26) must come before CUSA08392 (2026-11-18)
    save_titles_order = []
    for f in saves_manifest["files"]:
        if f["title_id"] not in save_titles_order:
            save_titles_order.append(f["title_id"])
    assert save_titles_order.index("PPSA21567") < save_titles_order.index("CUSA08392"), save_titles_order

    # Run 2: verify state.json cache deduplicates everything (0 uploaded_objects)
    env2 = os.environ.copy()
    env2["PS5STATS_ROOT"] = fake_root
    env2["PS5STATS_NO_HTTP"] = "1"
    res2 = subprocess.run([host_bin], env=env2, check=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    meta_manifest2 = json.load(open(os.path.join(store_dir, "manifests", "meta.json"), encoding="utf-8"))
    saves_manifest2 = json.load(open(os.path.join(store_dir, "manifests", "saves.json"), encoding="utf-8"))
    assert meta_manifest2["stats"]["uploaded_objects"] == 0, meta_manifest2["stats"]
    assert saves_manifest2["stats"]["uploaded_objects"] == 0, saves_manifest2["stats"]

    print("E2E host_test_v1 assertions passed (including dedup second run)!")
finally:
    mock_proc.terminate()
    mock_proc.wait(timeout=5)
PY

AFTER_HASH="$(cd "$FAKE" && find user system_data -printf '%p %y %s %T@\n' | LC_ALL=C sort | sha256sum)"
if [ "$BEFORE_HASH" != "$AFTER_HASH" ]; then
    echo "FAIL: fake root user/system_data tree was modified!"
    exit 1
fi

for dbfile in \
    "$FAKE/system_data/priv/mms/app.db" \
    "$FAKE/system_data/priv/system_logger2/nobackup/database/sl2_log.db"
do
    for suffix in -journal -wal -shm; do
        if [ -e "${dbfile}${suffix}" ]; then
            echo "FAIL: SQLite created sidecar file ${dbfile}${suffix}"
            exit 1
        fi
    done
done

# 6. Run live TLS smoke test against https://ps.metrolabs.mobi/api/ps5/health
bash "$ROOT_DIR/tests/tls_smoke_test.sh"
