#!/usr/bin/env python3
"""Generate fixture app.db and sl2_log.db for ps5stats host testing."""

import json
import os
import sqlite3
import sys


def make_app_db(path: str) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if os.path.exists(path):
        os.remove(path)
    conn = sqlite3.connect(path)
    cur = conn.cursor()

    cur.execute(
        """
        CREATE TABLE tbl_contentinfo (
            titleId TEXT PRIMARY KEY,
            titleName TEXT,
            contentId TEXT,
            AppInfoJson TEXT
        )
        """
    )
    big_json = json.dumps(
        {
            "titleId": "PPSA01234",
            "localizedParameters": {"en-US": {"titleName": "Astro Sample"}},
            "padding": "A" * 1500,
        }
    )
    for i in range(6):
        tid = f"PPSA0123{i}"
        cur.execute(
            "INSERT INTO tbl_contentinfo(titleId, titleName, contentId, AppInfoJson) VALUES (?, ?, ?, ?)",
            (tid, f"Sample Game {i} 中文", f"EP9000-{tid}_00-000000000000000{i}", big_json if i == 0 else '{"ok":1}'),
        )

    # Deliberately omit lastPlayedDate and InstalledDate to verify runtime PRAGMA table_info discovery
    cur.execute(
        """
        CREATE TABLE tbl_iconinfo_10000000 (
            titleId TEXT,
            titleName TEXT,
            playedTimeOnConsole INTEGER,
            lastAccessTime TEXT
        )
        """
    )
    for i in range(6):
        cur.execute(
            "INSERT INTO tbl_iconinfo_10000000(titleId, titleName, playedTimeOnConsole, lastAccessTime) VALUES (?, ?, ?, ?)",
            (f"PPSA0123{i}", f"Icon Game {i}", 3600 * (i + 1), f"2026-11-30T10:0{i}:00Z"),
        )

    # Second iconinfo table with minimal columns (also missing playedTimeOnConsole)
    cur.execute(
        """
        CREATE TABLE tbl_iconinfo_20000000 (
            titleId TEXT,
            titleName TEXT
        )
        """
    )
    cur.execute("INSERT INTO tbl_iconinfo_20000000(titleId, titleName) VALUES (?, ?)", ("CUSA00001", "PS4 Title"))

    conn.commit()
    conn.close()


def make_sl2_log_db(path: str) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if os.path.exists(path):
        os.remove(path)
    conn = sqlite3.connect(path)
    cur = conn.cursor()

    cur.execute(
        """
        CREATE TABLE tbl_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            event_id TEXT,
            created_date TEXT,
            log TEXT
        )
        """
    )
    long_log = json.dumps({"titleId": "PPSA01234", "durationSec": 4200, "extra": "Z" * 2500})
    for i in range(5):
        cur.execute(
            "INSERT INTO tbl_log(event_id, created_date, log) VALUES (?, ?, ?)",
            ("ApplicationSessionEndBi", f"2026-11-2{i}T20:00:00.000Z", long_log if i == 4 else f'{{"n":{i}}}'),
        )
    for i in range(4):
        ev = "ApplicationSessionStartBi" if i % 2 == 0 else "ApplicationSessionStartV2"
        cur.execute(
            "INSERT INTO tbl_log(event_id, created_date, log) VALUES (?, ?, ?)",
            (ev, f"2026-11-2{i}T18:00:00.000Z", f'{{"start":{i}}}'),
        )
    for i in range(3):
        cur.execute(
            "INSERT INTO tbl_log(event_id, created_date, log) VALUES (?, ?, ?)",
            ("SystemBoot", f"2026-11-2{i}T08:00:00.000Z", '{"boot":true}'),
        )

    conn.commit()
    conn.close()


def main() -> int:
    if len(sys.argv) != 2:
        print(f"Usage: {sys.argv[0]} <fake_root_or_fixtures_dir>", file=sys.stderr)
        return 1
    base = sys.argv[1]
    make_app_db(os.path.join(base, "system_data", "priv", "mms", "app.db"))
    make_sl2_log_db(os.path.join(base, "system_data", "priv", "system_logger2", "nobackup", "database", "sl2_log.db"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
