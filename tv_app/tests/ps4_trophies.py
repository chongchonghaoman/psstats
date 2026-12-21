"""Test PS4 trophy collection, strict UID isolation in notification2.db, caching, and daily/session collection."""
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.request

tv_bin = sys.argv[1]
fixture_dat = Path(sys.argv[2]).read_bytes()

A, B = 513995993, 513995994
A_HEX, B_HEX = f"{A:08x}", f"{B:08x}"
CUSA_NPBIND = "CUSA03980"
NPWR_NPBIND = "NPWR10824_00"
CUSA_NOTIF_ONLY = "CUSA08392"
NPWR_NOTIF_ONLY = "NPWR13872_00"
NPWR_UNBOUND = "NPWR22222_00"
NATIVE_PS5 = "PPSA21567"


def req(base, path, post=False):
    r = urllib.request.Request(base + path, data=b"{}" if post else None)
    with urllib.request.urlopen(r, timeout=10) as response:
        return json.load(response)


def select(root, uid_hex):
    tmp = root / "next"
    tmp.write_text(uid_hex)
    tmp.replace(root / "foreground-user")


with tempfile.TemporaryDirectory() as folder:
    root = Path(folder)
    app_db = root / "system_data/priv/mms/app.db"
    notif_db = root / "system_data/priv/mms/notification2.db"
    log_db = root / "system_data/priv/system_logger2/nobackup/database/sl2_log.db"
    app_db.parent.mkdir(parents=True)
    log_db.parent.mkdir(parents=True)

    for uid_hex, name in [(A_HEX, "AlicePS4"), (B_HEX, "BobPS4")]:
        home = root / "user/home" / uid_hex
        home.mkdir(parents=True)
        (home / "username.dat").write_text(name)

    with sqlite3.connect(app_db) as db:
        db.execute(f"CREATE TABLE tbl_iconinfo_{A_HEX}(titleId TEXT,titleName TEXT,playedTimeOnConsole INT)")
        db.executemany(
            f"INSERT INTO tbl_iconinfo_{A_HEX} VALUES(?,?,?)",
            [
                (CUSA_NPBIND, "BioShock Infinite", 36000),
                (CUSA_NOTIF_ONLY, "NieR:Automata", 28800),
                (NATIVE_PS5, "Black Myth: Wukong", 7200),
            ],
        )
        db.execute(f"CREATE TABLE tbl_iconinfo_{B_HEX}(titleId TEXT,titleName TEXT,playedTimeOnConsole INT)")
        db.execute(
            f"INSERT INTO tbl_iconinfo_{B_HEX} VALUES(?,?,?)",
            (CUSA_NPBIND, "BioShock Infinite", 1200),
        )

    # Place npbind.dat for installed PS4 titles
    for tid, npwr in [(CUSA_NPBIND, NPWR_NPBIND), (CUSA_NOTIF_ONLY, NPWR_NOTIF_ONLY)]:
        p = root / "system_data/priv/appmeta" / tid
        p.mkdir(parents=True)
        (p / "npbind.dat").write_bytes(b"\x00\x01\x02" + npwr.encode("ascii") + b"\x00\x00")

    # Alice has encrypted-img placeholder + decoded TRPTITLE.DAT fixture + unbound set
    t_a_bind = root / "user/home" / A_HEX / "trophy/data" / NPWR_NPBIND
    t_a_bind.mkdir(parents=True)
    (t_a_bind / "trophy.img").write_bytes(b"IMG_V1")
    (t_a_bind / "TRPTITLE.DAT").write_bytes(fixture_dat)

    # Bob has an empty trophy.img for NPWR_NPBIND? No, Bob only owns CUSA03980 in app.db with NO trophies!

    # Alice's notification2.db rows (BioShock trophy #1 + NieR #3 + legacy unbound + attained=false skip)
    alice_notif_1 = json.dumps({
        "telemetryData": {"parameters": {
            "isTrophyAttained": True, "isTrophyLegacy": True,
            "trophyGrade": "Bronze", "trophyId": 1,
            "trophyName": "Written in the Clouds",
            "trophyNpCommIdLegacy": NPWR_NPBIND
        }},
        "viewData": {
            "parameters": {"secondaryText": "Completed Lighthouse.", "game": {"trophySetName": "BioShock Infinite"}},
            "actions": [{"parameters": {"actionUrl": f"pstc:browse?comm={NPWR_NPBIND}&trophy=1"}}]
        }
    })
    alice_notif_nier = json.dumps({
        "telemetryData": {"parameters": {
            "isTrophyAttained": True, "isTrophyLegacy": True,
            "trophyGrade": "Silver", "trophyId": 3,
            "trophyName": "It's a Healthy Boy!",
            "trophyNpCommIdLegacy": NPWR_NOTIF_ONLY
        }},
        "viewData": {"parameters": {"secondaryText": "Birth of a machine.", "game": {"trophySetName": "NieR:Automata"}}}
    })
    alice_notif_skip = json.dumps({
        "telemetryData": {"parameters": {
            "isTrophyAttained": False, "isTrophyLegacy": True,
            "trophyGrade": "Gold", "trophyId": 2,
            "trophyNpCommIdLegacy": NPWR_NOTIF_ONLY
        }}
    })
    alice_notif_unbound = json.dumps({
        "telemetryData": {"parameters": {"isTrophyAttained": True, "isTrophyLegacy": True, "trophyGrade": "Platinum"}},
        "viewData": {
            "parameters": {"game": {"trophySetName": "Bloodborne"}, "secondaryText": "All trophies acquired."},
            "actions": [{"parameters": {"actionUrl": f"pstc:browse?comm={NPWR_UNBOUND}&trophy=0"}}]
        }
    })
    # Bob has a private notification row that must never appear in Alice's snapshot
    bob_notif = json.dumps({
        "telemetryData": {"parameters": {
            "isTrophyAttained": True, "isTrophyLegacy": True,
            "trophyGrade": "Gold", "trophyId": 99,
            "trophyName": "BobSecretTrophy",
            "trophyNpCommIdLegacy": NPWR_NPBIND
        }}
    })
    with sqlite3.connect(notif_db) as db:
        db.execute("CREATE TABLE notification(id INTEGER PRIMARY KEY AUTOINCREMENT, bundle_name TEXT, user_id INTEGER, created_date_time INTEGER, raw_data TEXT)")
        db.executemany(
            "INSERT INTO notification(bundle_name, user_id, created_date_time, raw_data) VALUES(?,?,?,?)",
            [
                ("local:Trophy", A, 1794800000000, alice_notif_1),
                ("local:Trophy", A, 1794805000000, alice_notif_nier),
                ("local:Trophy", A, 1794806000000, alice_notif_skip),
                ("local:Trophy", A, 1794807000000, alice_notif_unbound),
                ("local:Trophy", B, 1794809000000, bob_notif),
            ],
        )

    # sl2_log.db sessions crossing UTC+8 midnight (2026-11-26T15:30:00Z == 2026-11-26 23:30 UTC+8 -> 2026-11-27 00:30 UTC+8)
    with sqlite3.connect(log_db) as db:
        db.execute("CREATE TABLE tbl_log(event_id TEXT,created_date TEXT,log TEXT,"
                   "user_id0 INTEGER,user_id1 INTEGER,user_id2 INTEGER,user_id3 INTEGER)")
        s1 = {"appSessionId": "sess-ps5-1", "appTitleId": NATIVE_PS5, "appCategoryType": "ps5_native_game", "fgTime": [3600]}
        s2 = {"appSessionId": "sess-ps4-1", "appTitleId": CUSA_NPBIND, "appCategoryType": "ps4_game", "fgTime": [1800]}
        s_bob = {"appSessionId": "sess-bob", "appTitleId": CUSA_NPBIND, "appCategoryType": "ps4_game", "fgTime": [900]}
        db.executemany(
            "INSERT INTO tbl_log VALUES(?,?,?,?,?,?,?)",
            [
                ("ApplicationSessionStart", "2026-11-26T15:30:00.000Z", json.dumps(s1), A, None, None, None),
                ("ApplicationSessionEnd", "2026-11-26T16:30:00.000Z", json.dumps(s1), A, None, None, None),
                ("ApplicationSessionStart", "2026-11-27T12:00:00.000Z", json.dumps(s2), A, None, None, None),
                ("ApplicationSessionEnd", "2026-11-27T12:30:00.000Z", json.dumps(s2), A, None, None, None),
                ("ApplicationSessionEnd", "2026-11-27T14:00:00.000Z", json.dumps(s_bob), B, None, None, None),
            ],
        )

    select(root, A_HEX)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    base = f"http://127.0.0.1:{port}"
    proc = subprocess.Popen(
        [tv_bin],
        env=dict(os.environ, PS5STATS_ROOT=str(root), PS5STATS_NO_BROWSER="1",
                 PS5STATS_HTTP_PORT=str(port), PS5STATS_PLAYER_TEST_PORT="1"),
    )
    try:
        for _ in range(100):
            assert proc.poll() is None
            try:
                req(base, "/health")
                break
            except OSError:
                time.sleep(0.05)

        st_a = req(base, "/api/state")
        # Healthy native games must NOT count as estimated activity recovery!
        assert st_a["scan"] == "ok" and st_a["activity"] == "not_needed", st_a
        assert st_a["activityGames"] == 0 and st_a["activitySessions"] == 0, st_a
        games_a = {g["titleId"]: g for g in st_a["profile"]["games"]}

        # 1) BioShock (TRPTITLE.DAT + notification #1 enrichment)
        bioshock = games_a[CUSA_NPBIND]
        assert bioshock["trophies"]["supported"] is True
        assert bioshock["trophies"]["total"] == 81
        assert bioshock["trophies"]["earned"] == 5
        assert bioshock["trophies"]["counts"]["bronze"] == 1
        by_id = {t["id"]: t for t in bioshock["trophies"]["list"]}
        assert by_id[1]["name"] == "Written in the Clouds"
        assert by_id[1]["detail"] == "Completed Lighthouse."
        assert by_id[1]["grade"] == "bronze"
        assert by_id[41]["grade"] == "unknown" and by_id[41]["earned"] is True
        assert 99 not in by_id, "Bob's trophy notification leaked into Alice"

        # Verify dailyPlaytime & sessions on PS4 game + PS5 native game (midnight split!)
        assert bioshock["dailyPlaytime"] == [{"date": "2026-11-27", "seconds": 1800}], bioshock["dailyPlaytime"]
        assert len(bioshock["sessions"]) == 1 and bioshock["sessions"][0]["durationSec"] == 1800
        wukong = games_a[NATIVE_PS5]
        assert wukong["dailyPlaytime"] == [
            {"date": "2026-11-26", "seconds": 1800},
            {"date": "2026-11-27", "seconds": 1800},
        ], wukong["dailyPlaytime"]
        assert len(wukong["sessions"]) == 1 and wukong["sessions"][0]["durationSec"] == 3600

        # 2) NieR:Automata (notification2.db fallback when no trophy.img is present)
        nier = games_a[CUSA_NOTIF_ONLY]
        assert nier["trophies"]["supported"] is True
        assert nier["trophies"]["earned"] == 1 and nier["trophies"]["total"] == 1
        assert nier["trophies"]["counts"]["silver"] == 1
        assert nier["trophies"]["list"][0]["id"] == 3
        assert nier["trophies"]["list"][0]["name"] == "It's a Healthy Boy!"

        # 3) Unbound PS4 set from notification2.db (actionUrl comm/trophy extraction)
        bb = games_a[NPWR_UNBOUND]
        assert bb["trophyOnly"] is True and bb["platform"] == "ps4" and bb["name"] == "Bloodborne"
        assert bb["trophies"]["counts"]["platinum"] == 1

        # 4) Verify cache hit works even if raw TRPTITLE.DAT is removed while trophy.img mtime/size stay identical
        cache_file = root / "data/ps5stats/ps4_cache" / f"{A_HEX}_{NPWR_NPBIND}.cache"
        assert cache_file.is_file()
        (t_a_bind / "TRPTITLE.DAT").unlink()
        assert req(base, "/api/rescan", True)["ok"]
        st_cached = req(base, "/api/state")
        b_cached = next(g for g in st_cached["profile"]["games"] if g["titleId"] == CUSA_NPBIND)
        assert b_cached["trophies"]["total"] == 81 and b_cached["trophies"]["earned"] == 5

        # 5) Switch to Bob: must NOT see Alice's PS4 trophies or Alice's sessions
        select(root, B_HEX)
        assert req(base, "/api/rescan", True)["ok"]
        st_b = req(base, "/api/state")
        games_b = {g["titleId"]: g for g in st_b["profile"]["games"]}
        assert games_b[CUSA_NPBIND]["dailyPlaytime"] == [{"date": "2026-11-27", "seconds": 900}]
        # Bob had notification #99 for NPWR_NPBIND
        b_by_id = {t["id"]: t for t in games_b[CUSA_NPBIND]["trophies"]["list"]}
        assert set(b_by_id.keys()) == {99} and b_by_id[99]["name"] == "BobSecretTrophy"
        assert "Written in the Clouds" not in json.dumps(st_b)

        print("PASS PS4 trophies (TRPTITLE.DAT, notification2.db, cache, UID isolation) & dailyPlaytime/sessions")
    finally:
        try:
            if proc.poll() is None:
                req(base, "/quit")
        finally:
            if proc.wait(timeout=10) != 0:
                raise RuntimeError("ps4_trophies host test failed")
