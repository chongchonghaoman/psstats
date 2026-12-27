#!/usr/bin/env python3
import http.server
import json
import os
import pathlib
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

TV_HOST = sys.argv[1]
UID_HEX = "107410d5"
UID_INT = int(UID_HEX, 16)  # 276037845 (< 1e9, tests unpadded tbl_iconinfo_%lu)


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class DummyCloudHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 0:
            self.rfile.read(n)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"ok":true,"missing":[]}')


def http_json(base, path, post=False, owner=None):
    headers = {}
    data = None
    method = "GET"
    if post:
        method = "POST"
        data = b"{}"
        headers["Content-Type"] = "application/json"
        if owner is not None:
            headers["X-PSStats-Owner"] = str(owner)
    req = urllib.request.Request(f"{base}{path}", data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=3) as resp:
        return json.loads(resp.read().decode("utf-8"))


def http_text(base, path):
    with urllib.request.urlopen(f"{base}{path}", timeout=3) as resp:
        return resp.read().decode("utf-8", errors="replace")


def wait_until(fn, timeout=10.0, step=0.15):
    deadline = time.monotonic() + timeout
    last_err = None
    while time.monotonic() < deadline:
        try:
            res = fn()
            if res:
                return res
        except Exception as exc:
            last_err = exc
        time.sleep(step)
    raise AssertionError(f"condition timed out after {timeout}s (last_err={last_err})")


def open_wal_db(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), isolation_level=None)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA wal_autocheckpoint=0")
    return conn


def main():
    mock_port = free_port()
    srv = http.server.HTTPServer(("127.0.0.1", mock_port), DummyCloudHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    with tempfile.TemporaryDirectory() as tmp:
        root = pathlib.Path(tmp)
        (root / "foreground-user").write_text(UID_HEX, encoding="ascii")
        home = root / f"user/home/{UID_HEX}"
        home.mkdir(parents=True, exist_ok=True)
        (home / "username.dat").write_text("WalTester", encoding="utf-8")

        app_path = root / "system_data/priv/mms/app.db"
        app_conn = open_wal_db(app_path)
        app_conn.execute(
            f"CREATE TABLE tbl_iconinfo_{UID_INT}("
            "titleId TEXT, titleName TEXT, playedTimeOnConsole INT, "
            "lastPlayedDateOnConsole, lastPlayedDate, lastAccessTime)"
        )
        app_conn.execute(
            f"INSERT INTO tbl_iconinfo_{UID_INT} VALUES(?,?,?,?,?,?)",
            ("PPSA21567", "Black Myth: Wukong", 100, None, "2026-12-20T10:00:00.000Z", None),
        )
        app_conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")

        # Leave uncheckpointed updates in app.db-wal (live reader required to see 3600 & new titles).
        app_conn.execute("BEGIN")
        app_conn.execute(
            f"UPDATE tbl_iconinfo_{UID_INT} "
            "SET playedTimeOnConsole=3600, lastPlayedDateOnConsole=0, lastPlayedDate=? "
            "WHERE titleId='PPSA21567'",
            ("2026-12-21T11:22:33.000Z",),
        )
        app_conn.execute(
            f"INSERT INTO tbl_iconinfo_{UID_INT} VALUES(?,?,?,?,?,?)",
            ("PPSA01650", "Astro Bot", 720, "bad-date", None, "2026-12-22T08:00:00.000Z"),
        )
        app_conn.execute(
            f"INSERT INTO tbl_iconinfo_{UID_INT} VALUES(?,?,?,?,?,?)",
            ("PPSA99999", "WAL Activity Game", None, None, None, "2026-12-23T09:00:00.000Z"),
        )
        app_conn.execute("COMMIT")
        assert pathlib.Path(f"{app_path}-wal").stat().st_size > 0

        log_path = root / "system_data/priv/system_logger2/nobackup/database/sl2_log.db"
        log_conn = open_wal_db(log_path)
        log_conn.execute(
            "CREATE TABLE tbl_log(event_id TEXT, created_date TEXT, log TEXT, "
            "user_id0 INT, user_id1 INT, user_id2 INT, user_id3 INT)"
        )
        log_conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        log_conn.execute("BEGIN")
        log_conn.execute(
            "INSERT INTO tbl_log VALUES(?,?,?,?,?,?,?)",
            (
                "ApplicationSessionStart",
                "2026-12-23T08:00:00.000Z",
                json.dumps({"appTitleId": "PPSA99999", "appSessionId": "wal-sess-1", "appCategoryType": "ps5_native_game"}),
                UID_INT, -1, -1, -1,
            ),
        )
        log_conn.execute(
            "INSERT INTO tbl_log VALUES(?,?,?,?,?,?,?)",
            (
                "ApplicationSessionEndBi",
                "2026-12-23T08:30:00.000Z",
                json.dumps({"appTitleId": "PPSA99999", "appSessionId": "wal-sess-1", "appCategoryType": "ps5_native_game", "totalFgTime": 1800, "fgTime": [1800]}),
                UID_INT, -1, -1, -1,
            ),
        )
        log_conn.execute("COMMIT")
        assert pathlib.Path(f"{log_path}-wal").stat().st_size > 0

        notif_path = root / "system_data/priv/mms/notification2.db"
        notif_conn = open_wal_db(notif_path)
        notif_conn.execute(
            "CREATE TABLE notification(id INTEGER PRIMARY KEY, bundle_name TEXT, "
            "user_id INTEGER, created_date_time INTEGER, raw_data TEXT)"
        )
        notif_conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")

        http_port = free_port()
        base = f"http://127.0.0.1:{http_port}"
        env = os.environ.copy()
        env["PS5STATS_ROOT"] = str(root)
        env["PS5STATS_HTTP_PORT"] = str(http_port)
        env["PS5STATS_PLAYER_TEST_PORT"] = str(mock_port)
        env["PS5STATS_NO_BROWSER"] = "1"
        env["PSSTATS_TEST_FW"] = "0x13600000"

        proc = subprocess.Popen([TV_HOST], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        try:
            health = wait_until(lambda: (
                lambda h: h if h.get("scan") not in (None, "no_user") else None
            )(http_json(base, "/health")))
            assert health["app_db"] == "live", health
            assert health["log_db"] == "live", health

            state = http_json(base, "/api/state")
            games = {g["titleId"]: g for g in state["profile"]["games"]}
            assert games["PPSA21567"]["playtimeSec"] == 3600, games["PPSA21567"]
            assert games["PPSA21567"]["lastPlayed"] == "2026-12-21T11:22:33.000Z", games["PPSA21567"]
            assert games["PPSA01650"]["playtimeSec"] == 720, games["PPSA01650"]
            assert games["PPSA01650"]["lastPlayed"] == "2026-12-22T08:00:00.000Z", games["PPSA01650"]
            assert games["PPSA99999"]["playtimeSec"] == 1800, games["PPSA99999"]
            assert games["PPSA99999"].get("playtimeEstimated") is True, games["PPSA99999"]
            assert "NPWR12345_00" not in games, games

            # Append a legacy trophy notification to notification2.db-wal only -> cache must invalidate
            raw_notif = json.dumps({
                "telemetryData": {
                    "parameters": {
                        "isTrophyAttained": True,
                        "isTrophyLegacy": True,
                        "trophyNpCommIdLegacy": "NPWR12345_00",
                        "trophyId": 0,
                        "trophyGrade": "gold",
                        "trophyName": "WAL Gold Trophy",
                    }
                },
                "viewData": {
                    "parameters": {
                        "game": {"trophySetName": "Wal PS4 Game"}
                    }
                },
            })
            notif_conn.execute("BEGIN")
            notif_conn.execute(
                "INSERT INTO notification(id, bundle_name, user_id, created_date_time, raw_data) VALUES(?,?,?,?,?)",
                (1, "local:Trophy", UID_INT, 1798370000000, raw_notif),
            )
            notif_conn.execute("COMMIT")
            assert pathlib.Path(f"{notif_path}-wal").stat().st_size > 0

            rescan = http_json(base, "/api/rescan", post=True, owner=state["owner"])
            assert rescan["ok"] is True, rescan

            state2 = http_json(base, "/api/state")
            games2 = {g["titleId"]: g for g in state2["profile"]["games"]}
            assert "NPWR12345_00" in games2, games2
            assert games2["NPWR12345_00"]["name"] == "Wal PS4 Game", games2["NPWR12345_00"]
            assert games2["NPWR12345_00"]["trophies"]["earned"] == 1, games2["NPWR12345_00"]
            assert games2["NPWR12345_00"]["trophies"]["list"][0]["name"] == "WAL Gold Trophy"

            # Unlisted newly launched title should schedule rescan and NOT be counted prematurely
            (root / "foreground-game").write_text("501 501 PPSA55555 1000\n", encoding="ascii")
            wait_until(lambda: "title PPSA55555 not in allowlist yet" in http_text(base, "/log"), timeout=6.0)
            state_mid = http_json(base, "/api/state")
            assert all(g["titleId"] != "PPSA55555" for g in state_mid["profile"]["games"])

            # Insert newly installed game into app.db-wal -> automatic !game rescan picks it up (~3s + 2s sync)
            app_conn.execute("BEGIN")
            app_conn.execute(
                f"INSERT INTO tbl_iconinfo_{UID_INT} VALUES(?,?,?,?,?,?)",
                ("PPSA55555", "WAL Newly Launched", 60, None, "2026-12-27T12:00:00.000Z", None),
            )
            app_conn.execute("COMMIT")

            state3 = wait_until(lambda: (
                lambda st: st if any(g["titleId"] == "PPSA55555" for g in st["profile"]["games"]) else None
            )(http_json(base, "/api/state")), timeout=12.0, step=0.25)
            new_game = next(g for g in state3["profile"]["games"] if g["titleId"] == "PPSA55555")
            assert new_game["playtimeSec"] == 60, new_game

            q = http_json(base, "/quit")
            assert q["ok"] is True
            proc.wait(timeout=5)
            assert proc.returncode == 0
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)
            app_conn.close()
            log_conn.close()
            notif_conn.close()
            srv.shutdown()

    print("wal_and_rescan OK")


if __name__ == "__main__":
    main()
