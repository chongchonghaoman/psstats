#!/usr/bin/env python3
"""Generate synthetic v1 fixture root for ps5stats host e2e testing."""

import hashlib
import json
import os
import sqlite3
import struct
import sys


def write_bytes(path: str, data: bytes) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)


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
            lastAccessTime DATETIME,
            AppInfoJson TEXT
        )
        """
    )
    apps = [
        ("PPSA21567", "Black Myth: Wukong", "EP6900-PPSA21567_00-0000000000000001", "2026-11-26 13:48:25.000"),
        ("PPSA01650", "Astro's Playroom", "EP9000-PPSA01650_00-0000000000000002", "2026-11-20 10:00:00.000"),
        ("CUSA08392", "PS4 Sample Game", "EP0001-CUSA08392_00-0000000000000003", "2026-11-18 09:00:00.000"),
        ("NPXS40037", "PlayStation Plus", "IV9999-NPXS40037_00-XXXXXXXXXXXXXXXX", "2026-11-25 00:00:00.000"),
    ]
    for tid, name, cid, lat in apps:
        cur.execute(
            "INSERT INTO tbl_contentinfo(titleId, titleName, contentId, lastAccessTime, AppInfoJson) VALUES (?, ?, ?, ?, ?)",
            (tid, name, cid, lat, json.dumps({"TITLE_ID": tid, "TITLE": name})),
        )

    cur.execute(
        """
        CREATE TABLE tbl_iconinfo_1ea2f4d9 (
            titleId TEXT PRIMARY KEY,
            titleName TEXT,
            playedTimeOnConsole INT,
            lastPlayedDate DATETIME,
            lastPlayedDateOnConsole DATETIME,
            lastAccessTime DATETIME
        )
        """
    )
    icons = [
        ("PPSA21567", "黑神话：悟空", 36000, "2026-11-26 13:48:25.000", "2026-11-26 13:48:25.000", "2026-11-26 13:48:25.000"),
        ("PPSA01650", "Astro's Playroom", 7200, "2026-11-20 10:00:00.000", "2026-11-20 10:00:00.000", "2026-11-20 10:00:00.000"),
        ("CUSA08392", "PS4 Sample Game", 1800, "2026-11-18 09:00:00.000", "2026-11-18 09:00:00.000", "2026-11-18 09:00:00.000"),
        ("NPXS40037", "PlayStation Plus", 0, None, None, "2026-11-25 00:00:00.000"),
    ]
    for row in icons:
        cur.execute(
            "INSERT INTO tbl_iconinfo_1ea2f4d9 VALUES (?, ?, ?, ?, ?, ?)",
            row,
        )

    cur.execute(
        """
        CREATE TABLE tbl_concepticoninfo_1ea2f4d9 (
            localConceptId TEXT PRIMARY KEY,
            primaryTitleId TEXT,
            primaryTitleName TEXT,
            totalPlayedTime INT
        )
        """
    )
    cur.execute(
        "INSERT INTO tbl_concepticoninfo_1ea2f4d9 VALUES (?, ?, ?, ?)",
        ("100001", "PPSA21567", "Black Myth: Wukong", 36000),
    )

    cur.execute(
        """
        CREATE TABLE tbl_conceptmetadata (
            localConceptId TEXT PRIMARY KEY,
            conceptName TEXT
        )
        """
    )
    cur.execute("INSERT INTO tbl_conceptmetadata VALUES (?, ?)", ("100001", "Black Myth: Wukong"))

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
            event_id TEXT,
            created_date TEXT,
            log TEXT,
            record_id TEXT
        )
        """
    )
    cur.execute("CREATE INDEX record_id_idx ON tbl_log (record_id ASC)")
    rows = [
        ("ApplicationSessionStart", "2026-11-26T13:32:41.00Z", json.dumps({"appCategoryType": "ps5_native_game", "appSessionId": "63931296756000000", "appTitleId": "PPSA21567"}), "1001"),
        ("ApplicationSessionEndBi", "2026-11-26T13:48:25.00Z", json.dumps({"appCategoryType": "ps5_native_game", "appSessionId": "63931296756000000", "appTitleId": "PPSA21567", "fgTime": [922], "totalFgTime": 922}), "1002"),
        ("ApplicationSessionEnd", "2026-11-20T10:30:00.00Z", json.dumps({"appCategoryType": "ps5_native_game", "appSessionId": "63930778800000000", "appTitleId": "PPSA01650", "totalFgTime": 1800}), "1000"),
        ("ApplicationSessionCrash", "2026-11-18T09:10:00.00Z", json.dumps({"appCategoryType": "ps4_game", "appSessionId": "63930602400000000", "appTitleId": "CUSA08392", "totalFgTime": 600}), "0999"),
        ("SystemBoot", "2026-11-26T13:00:00.00Z", json.dumps({"boot": True}), "0998"),
    ]
    cur.executemany("INSERT INTO tbl_log(event_id, created_date, log, record_id) VALUES (?, ?, ?, ?)", rows)
    conn.commit()
    conn.close()


def make_ucp(path: str, entries: list[tuple[str, bytes]]) -> None:
    hdr_size = 0x60
    toc_size = len(entries) * 0x40
    data_off = hdr_size + toc_size

    hdr = bytearray(hdr_size)
    hdr[0:4] = b"\x0A\xC6\x28\xB2"
    struct.pack_into(">I", hdr, 0x10, len(entries))
    struct.pack_into(">I", hdr, 0x14, 0x40)

    toc = bytearray(toc_size)
    payload = bytearray()
    cur_off = data_off
    for idx, (name, blob) in enumerate(entries):
        nb = name.encode("utf-8")[:31]
        toc[idx * 0x40 : idx * 0x40 + len(nb)] = nb
        struct.pack_into(">Q", toc, idx * 0x40 + 32, cur_off)
        struct.pack_into(">Q", toc, idx * 0x40 + 40, len(blob))
        payload.extend(blob)
        cur_off += len(blob)

    write_bytes(path, bytes(hdr) + bytes(toc) + bytes(payload))


def make_t2pd(path: str) -> None:
    # Build valid T2PD with 2 records (one 0x500 def, one 0x800 earned progress)
    vs = bytearray(0x400)
    vs[:4] = b"T2TD"
    struct.pack_into(">I", vs, 0x08, 2)  # directory count

    def pack_rec(tag: int, body: bytes) -> bytes:
        rec_hdr = struct.pack(">IIII", tag, len(body), 1, 0)
        pad_len = ((0x10 + len(body) + 15) // 16) * 16 - 0x10 - len(body)
        return rec_hdr + body + (b"\x00" * pad_len)

    rec500 = pack_rec(0x500, struct.pack(">II", 0, 1))
    # The two 64-bit timestamps begin at byte 16 of the progress record.
    progress = struct.pack(">III4xQQ", 0, 1, 0, 63931297000000000, 0)
    rec800 = pack_rec(0x800, progress)

    off500 = 0x100
    off800 = 0x140
    vs[off500 : off500 + len(rec500)] = rec500
    vs[off800 : off800 + len(rec800)] = rec800

    struct.pack_into(">IIIIQ", vs, 0x30, 0x500, 8, 1, 1, off500)
    struct.pack_into(">IIIIQ", vs, 0x50, 0x800, len(progress), 1, 1, off800)

    digest = hashlib.sha256(bytes(vs)).digest()
    hdr = bytearray(0x40)
    hdr[0:4] = b"T2PD"
    struct.pack_into(">I", hdr, 0x0C, 0x420)
    struct.pack_into(">Q", hdr, 0x20, 1)
    write_bytes(path, bytes(hdr) + bytes(vs) + digest)


def make_sfo(path: str, entries: dict[str, str]) -> None:
    keys_buf = bytearray()
    data_buf = bytearray()
    index_entries = []
    for k, v in entries.items():
        koff = len(keys_buf)
        keys_buf.extend(k.encode("utf-8") + b"\x00")
        vb = v.encode("utf-8") + b"\x00"
        doff = len(data_buf)
        data_buf.extend(vb)
        while len(data_buf) % 4 != 0:
            data_buf.append(0)
        index_entries.append((koff, 0x0204, len(vb), len(vb), doff))

    while len(keys_buf) % 4 != 0:
        keys_buf.append(0)

    key_table_start = 0x14 + len(index_entries) * 0x10
    data_table_start = key_table_start + len(keys_buf)
    hdr = struct.pack("<IIIII", 0x46535000, 0x00000101, key_table_start, data_table_start, len(index_entries))
    idx_bytes = bytearray()
    for koff, fmt, ulen, mlen, doff in index_entries:
        idx_bytes.extend(struct.pack("<HHIII", koff, fmt, ulen, mlen, doff))
    write_bytes(path, hdr + bytes(idx_bytes) + bytes(keys_buf) + bytes(data_buf))


def main() -> int:
    if len(sys.argv) != 2:
        print(f"Usage: {sys.argv[0]} <fake_root>", file=sys.stderr)
        return 1
    base = sys.argv[1]

    make_app_db(os.path.join(base, "system_data/priv/mms/app.db"))
    make_sl2_log_db(os.path.join(base, "system_data/priv/system_logger2/nobackup/database/sl2_log.db"))

    # appmeta + npbind
    write_bytes(
        os.path.join(base, "user/appmeta/PPSA21567/param.json"),
        json.dumps({"titleId": "PPSA21567", "localizedParameters": {"zh-Hans": {"titleName": "黑神话：悟空"}, "en-US": {"titleName": "Black Myth: Wukong"}}}).encode("utf-8"),
    )
    write_bytes(os.path.join(base, "user/appmeta/PPSA21567/icon0.png"), b"\x89PNG\r\n\x1a\nICON_WUKONG")
    write_bytes(os.path.join(base, "user/appmeta/CUSA08392/icon0.png"), b"\x89PNG\r\n\x1a\nICON_PS4")
    write_bytes(os.path.join(base, "user/appmeta/NPXS40037/param.json"), b'{"titleId":"NPXS40037"}')
    write_bytes(os.path.join(base, "system_data/priv/appmeta/PPSA21567/npbind.dat"), b"\x00\x01NPWR24170_00\x00")
    write_bytes(os.path.join(base, "system_data/priv/appmeta/CUSA08392/npbind.dat"), b"\x00\x01NPWR13872_00\x00")
    make_sfo(os.path.join(base, "system_data/priv/appmeta/CUSA08392/param.sfo"), {"TITLE": "PS4 Sample Game", "TITLE_ID": "CUSA08392"})

    # user home
    uid = "1ea2f4d9"
    write_bytes(os.path.join(base, f"user/home/{uid}/username.dat"), b"JimTest\r\n\x00")
    make_t2pd(os.path.join(base, f"user/home/{uid}/trophy2/nobackup/data/NPWR24170_00/TRPTITLE.DAT"))

    # PS4 trophy presence + forbidden files
    write_bytes(os.path.join(base, f"user/home/{uid}/trophy/data/NPWR13872_00/sealedkey"), b"FORBIDDEN_SEALEDKEY")
    write_bytes(os.path.join(base, f"user/home/{uid}/trophy/data/NPWR13872_00/trophy.img"), b"FORBIDDEN_TROPHYIMG")
    write_bytes(os.path.join(base, f"user/home/{uid}/np/auth.dat"), b"FORBIDDEN_AUTH")
    write_bytes(os.path.join(base, f"user/home/{uid}/config.dat"), b"FORBIDDEN_CFG")
    write_bytes(os.path.join(base, "system_data/priv/home/secret.bin"), b"FORBIDDEN_PRIVHOME")

    # UCP containers
    make_ucp(
        os.path.join(base, "user/trophy2/nobackup/conf/NPWR24170_00/TROPHY.UCP"),
        [
            ("tropconf.json", json.dumps({"trophies": [{"id": 0, "grade": "P", "hidden": False}]}).encode("utf-8")),
            ("tropmeta_zh-Hans.json", json.dumps({"trophySetName": "黑神话：悟空", "trophies": [{"id": 0, "name": "全成就", "detail": "获得所有奖杯"}]}).encode("utf-8")),
            ("tropmeta_en-US.json", json.dumps({"trophySetName": "Black Myth", "trophies": [{"id": 0, "name": "Platinum", "detail": "All trophies"}]}).encode("utf-8")),
            ("tropmeta_fr-FR.json", b'{"ignored":"fr"}'),
            ("icon0.png", b"\x89PNG\r\n\x1a\nSETICON"),
            ("TROP000.PNG", b"\x89PNG\r\n\x1a\nT000"),
            ("TROP001.PNG", b"\x89PNG\r\n\x1a\nT001"),
        ],
    )
    # Bad magic UCP
    write_bytes(os.path.join(base, "user/trophy2/nobackup/conf/NPWR99999_00/TROPHY.UCP"), b"BAD_MAGIC_UCP_FILE" * 8)
    # Fallback lang + PNG cap (>12 MiB) UCP
    big_png = b"\x89PNG\r\n\x1a\n" + (b"P" * (7 * 1024 * 1024))
    make_ucp(
        os.path.join(base, "user/trophy2/nobackup/conf/NPWR88888_00/TROPHY.UCP"),
        [
            ("tropconf.json", json.dumps({"trophies": [{"id": 0, "grade": "B"}]}).encode("utf-8")),
            ("tropmeta_ko-KR.json", json.dumps({"trophies": [{"id": 0, "name": "KO Trophy"}]}).encode("utf-8")),
            ("TROP000.PNG", big_png),
            ("TROP001.PNG", big_png),  # exceeds 12 MiB cap -> must be skipped
        ],
    )

    # Sparse saves (5 MiB: 4 MiB non-zero + 1 MiB all-zero) + skip files
    sparse_save = (b"SAVE_DATA_NONZERO_" * 233016)[: 4 * 1024 * 1024] + (b"\x00" * (1024 * 1024))
    write_bytes(os.path.join(base, f"user/home/{uid}/savedata_prospero/PPSA21567/sdimg_sce_sdmemory"), sparse_save)
    write_bytes(os.path.join(base, f"user/home/{uid}/savedata_prospero/PPSA21567/sdimg_sce_bu_sce_sdmemory"), b"BACKUP_SKIP")
    write_bytes(os.path.join(base, f"user/home/{uid}/savedata_prospero/_tmp_sdmemory"), b"TMP_SKIP")
    write_bytes(os.path.join(base, f"user/home/{uid}/savedata_prospero_for_cloud/PPSA21567/sdimg_cloud"), b"CLOUD_SKIP")
    write_bytes(os.path.join(base, f"user/home/{uid}/savedata_prospero/PPSA99999/sdimg_excluded"), b"EXCLUDED_SKIP")

    make_sfo(
        os.path.join(base, f"user/home/{uid}/savedata_prospero_meta/user/PPSA21567/sce_sdmemory.sfo"),
        {"MAINTITLE": "黑神话：悟空", "SUBTITLE": "第一章", "DETAIL": "自动存档"},
    )
    write_bytes(os.path.join(base, f"user/home/{uid}/savedata_prospero_meta/user/PPSA21567/sce_sdmemory_icon0.png"), b"\x89PNG\r\n\x1a\nSAVEICON")
    write_bytes(os.path.join(base, f"user/home/{uid}/savedata/CUSA08392/sdimg_Save0"), b"PS4_SAVE_DATA")
    write_bytes(os.path.join(base, f"user/home/{uid}/savedata/CUSA08392/Save0.bin"), b"PS4_BIN_DATA")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
