"""Exercise the real host collector with isolated, synthetic PS5 data."""
import datetime
import hashlib
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.request

A, B, C, D = 513995993, 513995994, 513995995, 513995996
GAME, NATIVE, OTHER, ZERO = "PPSA12345", "PPSA00001", "CUSA12345", "CUSA00002"
START = "2026-11-26T12:00:00.00Z"
END = "2026-11-26T12:10:00.00Z"
TICK = int(datetime.datetime.fromisoformat(START.replace("Z", "+00:00")).timestamp()) * 1000000 + 62135596800000000


def req(path, post=False):
    r = urllib.request.Request(base + path, data=b"{}" if post else None)
    with urllib.request.urlopen(r, timeout=10) as response:
        return json.load(response)


def event(key, participants, kind="EndBi", game=GAME, **extra):
    body = {"appSessionId": key, "appTitleId": game, "appCategoryType": "ps5_native_game", **extra}
    return ("ApplicationSession" + kind, START if kind == "Start" else END, json.dumps(body),
            *participants, *([None] * (4 - len(participants))))


def install(rows):
    with sqlite3.connect(log_db) as db:
        db.execute("DROP TABLE IF EXISTS tbl_log")
        db.execute("CREATE TABLE tbl_log(event_id TEXT,created_date TEXT,log TEXT,"
                   "user_id0 INTEGER,user_id1 INTEGER,user_id2 INTEGER,user_id3 INTEGER)")
        db.executemany("INSERT INTO tbl_log VALUES(?,?,?,?,?,?,?)", rows)


def select(uid):
    tmp = root / "next"
    tmp.write_text(f"{uid:08x}")
    tmp.replace(root / "foreground-user")


def files():
    return {p.name: hashlib.sha256(p.read_bytes()).hexdigest()
            for directory in (app_db.parent, log_db.parent) for p in directory.iterdir()}

def fresh_player(uid):
    # Only discard fixtures for an inactive user in this temporary test root.
    # The reader tests below intentionally exercise a brand new library.
    assert (root / "foreground-user").read_text()!=f"{uid:08x}"
    for saved in (root/"data/ps5stats").glob(f"playclock-{uid:08x}-*.v4"):
        saved.unlink()


def check(uid, expected, sessions, status="ok"):
    select(uid)
    before = files()
    assert req("/api/rescan", True)["ok"]
    state = req("/api/state")
    health = req("/health")
    assert files() == before, "SQLite created a sidecar or changed a database"
    assert state["profile"]["profileName"] == ("Alice" if uid == A else "Bob")
    games = {game["titleId"]: game for game in state["profile"]["games"]}
    actual = {k: g["playtimeSec"] for k, g in games.items()}
    assert actual == expected, (actual, expected, health)
    assert health["activity"] == state["activity"] == status, health
    assert health["activity_sessions"] == state["activitySessions"] == sessions, health
    assert health["activity_games"] == sum(bool(g.get("playtimeEstimated")) for g in games.values())
    assert health["unknown_times"] == sum(v is None for v in expected.values())
    assert "appSessionId" not in json.dumps(state) and "user_id0" not in json.dumps(state)
    return state


with tempfile.TemporaryDirectory() as folder:
    root = Path(folder)
    app_db = root / "system_data/priv/mms/app.db"
    log_db = root / "system_data/priv/system_logger2/nobackup/database/sl2_log.db"
    for parent in (log_db.parent, app_db.parent):
        parent.mkdir(parents=True)
    for uid, player in [(A, "Alice"), (B, "Bob")]:
        home = root / "user/home" / f"{uid:08x}"
        home.mkdir(parents=True)
        (home / "username.dat").write_text(player)
    with sqlite3.connect(app_db) as db:
        db.execute(f"CREATE TABLE tbl_iconinfo_{A:010d}(titleId TEXT,titleName TEXT,playedTimeOnConsole INT)")
        db.executemany(f"INSERT INTO tbl_iconinfo_{A:010d} VALUES(?,?,?)",
                       [(GAME, "Shared Game", None), (NATIVE, "Native", 7200), (ZERO, "Unplayed", 0)])
        db.execute(f"CREATE TABLE tbl_iconinfo_{B:08x}(titleId TEXT,titleName TEXT)")
        db.executemany(f"INSERT INTO tbl_iconinfo_{B:08x} VALUES(?,?)", [(GAME, "Shared Game"), (OTHER, "Solo")])
    select(A)
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    base = f"http://127.0.0.1:{port}"
    proc = subprocess.Popen([sys.argv[1]], env=dict(os.environ, PS5STATS_ROOT=folder,
        PS5STATS_NO_BROWSER="1", PS5STATS_HTTP_PORT=str(port), PS5STATS_PLAYER_TEST_PORT="1"))
    try:
        for _ in range(100):
            assert proc.poll() is None
            try:
                req("/health")
                break
            except OSError:
                time.sleep(.05)
        original = {NATIVE: 7200, ZERO: 0, GAME: None}
        check(A, original, 0, "unavailable")
        with socket.create_connection(("127.0.0.1", port), timeout=3) as split:
            split.sendall(b"POST /api/pair/unlink HTTP/1.1\r\nHost: localhost\r\n"
                          b"Content-Length: 2\r\nX-PSStats-Owner: 0\r\n\r\n")
            time.sleep(.04)
            split.sendall(b"{}")
            reply = split.makefile("rb").read()
            assert b"409 Conflict" in reply and b"player_changed" in reply
        install([
            event("joint", [A, B], fgTime=[400, 170], totalFgTime=570),
            event("joint", [A, B], fgTime=[400, 170], totalFgTime=570),
            event("joint", [A, B], kind="End", totalFgTime=570),
            event("joint", [A], kind="Crash", totalFgTime=570),
            event("solo-a", [A, 255, -1, 0], totalFgTime=60),
            event("solo-b", [B], totalFgTime=900),
            event("slots", [C, D, B, A], fgTime=[1, 2, 3, 4], totalFgTime=1000),
            event("no-split", [A, B], kind="Start"),
            event("no-split", [A, B], totalFgTime=600),
            event("not-a-game", [A], appCategoryType="ps5_common_dialog", totalFgTime=200),
            event("ignore-share", [B], game=OTHER, totalFgTime=1800),
            event("not-a-title", [A], game=OTHER, totalFgTime=200),
            event("no-add", [A], game=NATIVE, totalFgTime=9999),
            event("no-owner", [], totalFgTime=700),
            event("ambiguous", [B, B], fgTime=[100, 200]),
            event("unknown-role", [C, B], fgTime=[120], totalFgTime=120),
            event("wrong-type", [A], fgTime=["90"]),
            event("too-long", [A], totalFgTime=86401),
            event("partial", [A], kind="Start"),
            ("ApplicationSessionEnd", END, "{invalid", A, None, None, None)
        ])
        first = check(A, {**original, GAME: 464}, 3)
        assert first["scan"] == "estimated_playtime"
        check(B, {GAME: 1073, OTHER: 1800}, 4)
        check(A, {**original, GAME: 464}, 3)
        print("PASS per-player foreground time, four slots, deduplication, A/B/A, native counter and library isolation")

        install([
            event("wall", [A], kind="Start"), event("wall", [A], kind="End"),
            event(str(TICK), [A], kind="Crash"),
            event(TICK + 1, [A], fgTime=[80]), event(TICK + 2, [A], fgTime=[90]),
            event("only-zero", [A], game=ZERO, fgTime=10),
            event("bad", [A], kind="Start"), event("bad", [B], kind="End"),
            event(str(TICK + 3), [A], kind="Start"),
            event(str(TICK + 3), [B], kind="End", totalFgTime=444),
            event(str(TICK + 4), [A], kind="Start"),
            event(str(TICK + 4), [B], kind="Crash"),
            event("idle", [B], kind="Start"), event("idle", [B], fgTime=[0]),
        ])
        check(A, {NATIVE: 7200, GAME: 1370, ZERO: 10}, 5)
        fresh_player(B)
        check(B, {GAME: None, OTHER: None}, 0, "no_matches")
        print("PASS start/end, crash RTC, lossless adjacent 17-digit IDs, unpaired and idle sessions")

        fresh_player(A)
        install([event("one", [A], totalFgTime=42)])
        with sqlite3.connect(log_db) as db:
            db.execute("ALTER TABLE tbl_log RENAME TO old")
            db.execute("CREATE TABLE tbl_log AS SELECT event_id, created_date, log FROM old")
        check(A, original, 0, "no_user_fields")
        log_db.write_bytes(b"not a database")
        check(A, original, 0, "read_error")
        log_db.unlink()
        install([event("with-valid", [A], totalFgTime=41)] * 30001)
        check(A, {**original, GAME:41}, 1)
        check(B, {GAME: None, OTHER: None}, 0, "no_matches")
        fresh_player(A)
        install([event("unique-"+str(i),[A],totalFgTime=1) for i in range(30001)])
        check(A, original, 0, "limited")
        print("PASS 30001 repeated rows counted once. Unknown UID, corruption and distinct-session overflow fail closed.")
    finally:
        try:
            if proc.poll() is None:
                req("/quit")
        finally:
            if proc.wait(timeout=10) != 0:
                raise RuntimeError("host test failed")
