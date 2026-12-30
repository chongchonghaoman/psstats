"""Check trophy metadata, ambiguous names and cover selection on the local host build."""
import importlib.util
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

UID = "1ea2f4d9"
TABLE = "tbl_iconinfo_" + UID
OPEN = urllib.request.build_opener(urllib.request.ProxyHandler({})).open
PNG = b"\x89PNG\r\n\x1a\n"  # Byte markers for testing which file is served, no image decoder.


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def prepare(fix, root):
    (root / "foreground-user").write_text(UID)
    home = root / "user/home" / UID
    home.mkdir(parents=True)
    (home / "username.dat").write_text("Fixture")
    dbpath = root / "system_data/priv/mms/app.db"
    dbpath.parent.mkdir(parents=True)
    with sqlite3.connect(dbpath) as db:
        db.execute(f"CREATE TABLE {TABLE} (titleId TEXT, titleName TEXT, playedTimeOnConsole INT, lastPlayedDateOnConsole, lastPlayedDate, lastAccessTime)")
        db.executemany(f"INSERT INTO {TABLE} VALUES (?, ?, ?, NULL, NULL, NULL)", [
            ("PPSA10001", "Bound", 600),
            ("PPSA10002", "Solo", 1200),
            ("PPSA10003", "Both", 1800),
            ("PPSA10004", "Both", 2400),
            ("PPSA10005", "Original", 3000),
            ("PPSA10006", "Twins", 3600),
            ("PPSA10007", "Native", 4200),
        ])
    db.close()

    def bind(game, npwr):
        fix.write_bytes(str(root / "system_data/priv/appmeta" / game / "npbind.dat"), npwr.encode() + b"\0")

    def add(number, name, *, old=False, nested=True, plain=False):
        npwr = f"NPWR{number:05d}_00"
        fix.make_t2pd(str(home / "trophy2/nobackup/data" / npwr / "TRPTITLE.DAT"))
        info = {"metadata": {"titleMetadata": {"name": name}}} if nested else {"trophySetName": name}
        if name == "Solo":
            info["title"] = "Outer title"
        info["trophies"] = [{"id": 0, "name": "First " + name, "detail": "Fixture"}]
        entries = [
            ("tropconf.json", b'{"trophies":[{"id":0,"grade":"S","hidden":false}]}'),
            ("tropmeta_en-US.json", json.dumps(info).encode()),
            ("icon0_en-US.png", PNG + name.encode()),
        ]
        if plain:
            entries.append(("icon0.png", PNG + b"default"))
        path = root / "user/trophy2/nobackup/conf" / npwr / "TROPHY.UCP"
        fix.make_ucp(str(path), entries)
        if not old:
            payload = path.read_bytes()
            path.write_bytes(payload[:4][::-1] + payload[4:])
        return npwr

    bind("PPSA10001", add(40001, "Bound", nested=False))
    add(40002, "Solo")
    add(40003, "Both", old=True, nested=False)
    add(40004, "Vault", old=True)
    bind("PPSA10005", add(40005, "Original", old=True, nested=False, plain=True))
    add(40006, "NoCard", nested=False)
    add(40007, "IconOnly", old=True, nested=False)
    add(40008, "DefaultIcon", old=True, nested=False, plain=True)
    add(40010, "Twins")
    add(40011, "Twins")
    bind("PPSA10007", add(40012, "Native"))
    fix.write_bytes(str(root / "user/appmeta/PPSA10007/icon0.png"), PNG + b"appmeta")
    return bind, add


def observe(fix, exe):
    with tempfile.TemporaryDirectory(prefix="psstats-display-") as folder:
        root = Path(folder)
        bind, add = prepare(fix, root)
        http = port()
        env = dict(os.environ, PS5STATS_ROOT=folder, PS5STATS_HTTP_PORT=str(http),
                   PS5STATS_PLAYER_TEST_PORT=str(port()), PS5STATS_NO_BROWSER="1")
        base = f"http://127.0.0.1:{http}"

        def state():
            with OPEN(base + "/api/state", timeout=2) as r:
                return json.load(r)

        def cover(tid):
            try:
                with OPEN(base + "/api/cover/" + tid, timeout=2) as r:
                    data = r.read()
                    assert data.startswith(PNG)
                    return data[len(PNG):].decode()
            except urllib.error.HTTPError as e:
                if e.code != 404:
                    raise
                return None

        proc = subprocess.Popen([str(Path(exe).resolve())], cwd=root, env=env,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for _ in range(100):
                if proc.poll() is not None:
                    raise RuntimeError("HOST_TEST stopped during startup")
                try:
                    st = state()
                    if st.get("profile", {}).get("games"):
                        break
                except (OSError, TypeError, AttributeError):
                    pass
                time.sleep(.05)
            else:
                raise RuntimeError("fixture profile never became ready")
            games = {g["titleId"]: g for g in st["profile"]["games"]}
            assert set(f"PPSA1000{i}" for i in range(1, 8)) <= games.keys(), games.keys()
            assert not games["PPSA10006"].get("npwr")
            assert {"NPWR40010_00", "NPWR40011_00"} <= games.keys()
            assert not games["PPSA10003"].get("npwr") and not games["PPSA10004"].get("npwr")
            assert "NPWR40002_00" not in games
            assert cover("PPSA10007") == "appmeta"
            result = {
                "legacy_bound_silver": games["PPSA10005"]["trophies"]["counts"]["silver"],
                "new_header_bound_silver": games["PPSA10001"]["trophies"]["counts"]["silver"],
                "nested_title_only": "NPWR40004_00" in games,
                "new_header_only": "NPWR40006_00" in games,
                "localized_icon_only": cover("NPWR40007_00"),
                "default_icon_preferred": cover("NPWR40008_00"),
                "unique_binding": games["PPSA10002"].get("npwr"),
                "unique_earned": games["PPSA10002"].get("trophies", {}).get("earned"),
                "unique_cover": cover("PPSA10002"),
                "duplicate_name_trophy_location": sorted(k for k, g in games.items() if g.get("npwr") == "NPWR40003_00"),
                "bound_no_app_icon": cover("PPSA10001"),
                "bound_ucp_icon_control": cover("NPWR40001_00"),
            }
            # A later, authoritative binding replaces a previous name-based guess.
            bind("PPSA10002", add(40009, "Rebound"))
            req = urllib.request.Request(base + "/api/rescan", data=b"{}",
                                         headers={"X-PSStats-Owner": str(st["owner"])})
            with OPEN(req, timeout=5) as r:
                assert json.load(r)["ok"]
            newer = state()
            game = next(g for g in newer["profile"]["games"] if g["titleId"] == "PPSA10002")
            result.update(rescan_binding=game.get("npwr"), rescan_cover=cover("PPSA10002"),
                          rescan_expected_icon=cover("NPWR40009_00"),
                          rescan_artwork_registered="PPSA10002" in newer["artwork"])
            assert result["rescan_binding"] == "NPWR40009_00"
            return result
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


if __name__ == "__main__":
    repo = Path(__file__).resolve().parents[2]
    spec = importlib.util.spec_from_file_location("fix", repo / "tests/make_v1_fixtures.py")
    fix = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fix)
    results = observe(fix, sys.argv[1])
    expected = {
        "legacy_bound_silver": 1, "new_header_bound_silver": 1,
        "nested_title_only": True, "new_header_only": True,
        "localized_icon_only": "IconOnly", "default_icon_preferred": "default",
        "unique_binding": "NPWR40002_00", "unique_earned": 1, "unique_cover": "Solo",
        "duplicate_name_trophy_location": ["NPWR40003_00"],
        "bound_no_app_icon": "Bound", "bound_ucp_icon_control": "Bound",
        "rescan_binding": "NPWR40009_00", "rescan_cover": "Rebound",
        "rescan_expected_icon": "Rebound", "rescan_artwork_registered": True,
    }
    assert results == expected, results
    print("PS5 trophy metadata, matching, covers and rescan OK")
