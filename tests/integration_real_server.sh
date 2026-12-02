#!/usr/bin/env bash
# Payload host build <-> real server/ handlers (fake in-memory Blob store). No network beyond 127.0.0.1.
set -euo pipefail
export PATH="$HOME/.local/bin:$PATH"
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
TMP_DIR="$(mktemp -d /tmp/ps5stats_integ.XXXXXX)"
SRV=""
cleanup() {
    if [[ -n "$SRV" ]]; then kill "$SRV" 2>/dev/null || true; fi
    python3 -c 'import shutil,sys;shutil.rmtree(sys.argv[1],True)' "$TMP_DIR"
}
trap cleanup EXIT
mkdir -p "$TMP_DIR/v/bearssl"
for f in $(find "$ROOT_DIR/survey/external/bearssl/src" -name '*.c' | sort); do rel="${f#$ROOT_DIR/survey/external/bearssl/src/}"; o="$TMP_DIR/v/bearssl/${rel%.c}.o"; mkdir -p "$(dirname "$o")"; clang -O2 -w -DBR_USE_UNIX_TIME=1 -DBR_USE_URANDOM=0 -DBR_RDRAND=0 -I"$ROOT_DIR/survey/external/bearssl/inc" -I"$ROOT_DIR/survey/external/bearssl/src" -c "$f" -o "$o"; done
clang -O2 -w -DMINIZ_NO_ARCHIVE_APIS -DMINIZ_NO_STDIO -DMINIZ_NO_TIME -I"$ROOT_DIR/survey/external/miniz" -c "$ROOT_DIR/survey/external/miniz/miniz.c" -o "$TMP_DIR/v/miniz.o"
clang -O2 -w -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_DEFAULT_MEMSTATUS=0 -DSQLITE_OMIT_WAL=0 -DSQLITE_TEMP_STORE=3 -c "$ROOT_DIR/survey/external/sqlite/sqlite3.c" -o "$TMP_DIR/v/sqlite3.o"
S="$ROOT_DIR/payload/src"
clang -Wall -Werror -O2 -g -DHOST_TEST -I"$S" -I"$ROOT_DIR/survey/external/bearssl/inc" -I"$ROOT_DIR/survey/external/miniz" -I"$ROOT_DIR/survey/external/sqlite" \
  $S/main.c $S/common.c $S/json.c $S/notify.c $S/config.c $S/net.c $S/state.c $S/objects.c $S/manifest.c $S/collect_db.c $S/collect_meta.c $S/collect_saves.c $S/httpd.c \
  "$S/player_sync.c" "$S/player_playtime.c" "$ROOT_DIR/companion/device_link.c" "$ROOT_DIR/companion/vendor/cjson/cJSON.c" \
  $(find "$TMP_DIR/v/bearssl" -name '*.o' | sort) "$TMP_DIR/v/miniz.o" "$TMP_DIR/v/sqlite3.o" -o "$TMP_DIR/host"
node "$ROOT_DIR/tests/player_sync_integration.mjs" "$TMP_DIR/host"
FAKE="$TMP_DIR/fake"; python3 "$ROOT_DIR/tests/make_v1_fixtures.py" "$FAKE" >/dev/null
# Metadata for a title that can only be discovered through a save directory.
mkdir -p "$FAKE/user/appmeta/PPSA99999"
printf '%s\n' '{"titleId":"PPSA99999","localizedParameters":{"en-US":{"titleName":"Save-only fixture"}}}' > "$FAKE/user/appmeta/PPSA99999/param.json"
TOKEN="integ_$(python3 -c 'import secrets;print(secrets.token_hex(24))')"
node "$ROOT_DIR/tests/integration_server.mjs" "$ROOT_DIR" "$TOKEN" 18990 > "$TMP_DIR/srv.log" 2>&1 & SRV=$!
for i in $(seq 50); do grep -q READY "$TMP_DIR/srv.log" && break; sleep 0.2; done
mkdir -p "$FAKE/data/ps5stats"
python3 - "$FAKE/data/ps5stats/upload.json" "$TOKEN" <<'PY'
import json,sys; json.dump({"url":"http://127.0.0.1:18990/api/ps5/upload","token":sys.argv[2],"retries":1,"timeout_sec":20,"stats_only":True,"backup_saves":True,"save_budget_mb":700,"local_http":False},open(sys.argv[1],"w"))
PY
PS5STATS_ROOT="$FAKE" timeout 300 "$TMP_DIR/host" > "$TMP_DIR/stats.log" 2>&1
curl --fail --silent http://127.0.0.1:18990/__dump > "$TMP_DIR/stats.json"
python3 - "$TMP_DIR/stats.json" "$FAKE/data/ps5stats/upload.json" <<'PY'
import json, sys
from pathlib import Path
result = json.loads(Path(sys.argv[1]).read_text())
game = result['details']['PPSA21567']
award = next(t for t in game['trophies']['list'] if t['id'] == 0)
assert game['playtimeSec'] == 36000 and game['npwr'] == 'NPWR24170_00'
assert award['earned'] is True and award['name'] == '全成就' and award['earnedAt']
assert result['view/summary.json']['totals']['saves']['snapshots'] == 0
assert 'PPSA99999' not in result['details'], 'a save-only title entered the stats library'
print('First-party stats sync: 36000 seconds, named earned platinum, zero save snapshots.')
config_file = Path(sys.argv[2]); config = json.loads(config_file.read_text()); del config['stats_only']
config_file.write_text(json.dumps(config))
PY
PS5STATS_ROOT="$FAKE" timeout 300 "$TMP_DIR/host" > "$TMP_DIR/run1.log" 2>&1 || { tail -30 "$TMP_DIR/run1.log"; exit 1; }
curl -s http://127.0.0.1:18990/__dump > "$TMP_DIR/dump1.json"
PS5STATS_ROOT="$FAKE" timeout 300 "$TMP_DIR/host" > "$TMP_DIR/run2.log" 2>&1 || { tail -30 "$TMP_DIR/run2.log"; exit 1; }
curl -s http://127.0.0.1:18990/__dump > "$TMP_DIR/dump2.json"
python3 - "$TMP_DIR/dump1.json" "$TMP_DIR/dump2.json" "$TMP_DIR/run1.log" <<'PY'
import json,sys,collections
d1=json.load(open(sys.argv[1])); d2=json.load(open(sys.argv[2]))
for result in (d1, d2):
    game = result['details']['PPSA21567']
    assert game['playtimeSec'] == 36000, 'incorrect playtime from the console collector'
    assert game['npwr'] == 'NPWR24170_00', 'wrong trophy set for the title'
    trophy = next(t for t in game['trophies']['list'] if t['id'] == 0)
    assert trophy['name'] == '全成就' and trophy['grade'] == 'platinum'
    assert trophy['earned'] is True and trophy['earnedAt'], 'earned trophy lost in console sync'
    assert result['view/summary.json']['totals']['saves']['snapshots'] > 0
print("== run1 request log (status counts):", collections.Counter(l.split()[1]+" "+l.split()[2] for l in d1["requests"]))
for l in d1["requests"]:
    if "/upload" in l or " 4" in l[:30] or " 5" in l[:30]: print("  ", l[:400])
print("== run2 new requests:", collections.Counter(l.split()[1]+" "+l.split()[2] for l in d2["requests"][len(d1["requests"]):]))
s=d2["view/summary.json"]; print("== summary:", json.dumps(s, ensure_ascii=False)[:800])
g=d2["view/games.json"]; gl=g if isinstance(g,list) else (g or {}).get("games",[])
print("== games:", len(gl))
for x in gl: print("  ", json.dumps(x, ensure_ascii=False)[:400])
for k,v in d2["details"].items():
    v=v or {}; t=v.get("trophies") or []
    tl=t if isinstance(t,list) else t.get("list",[])
    print("== detail", k, "keys", list(v.keys())[:14], "trophies", len(tl), (json.dumps(tl[0],ensure_ascii=False)[:300] if tl else ""))
print("== saves:", json.dumps(d2["view/saves.json"], ensure_ascii=False)[:900])
print("== usage:", d2["stats/usage.json"])
print("== payload log tail:"); print(open(sys.argv[3]).read()[-1500:])
PY
