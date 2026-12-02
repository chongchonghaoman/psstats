import test from "node:test";
import assert from "node:assert/strict";

import { handleUpload } from "../cloud-functions/api/ps5/upload.js";
import { handleReingest } from "../cloud-functions/api/ps5/reingest.js";
import { parseT2pd } from "../lib/ingest/t2pd.js";
import { extractTropConf, extractTropMeta, mapTrophyIcons } from "../lib/ingest/trop.js";
import { parseSfo } from "../lib/ingest/sfo.js";
import { extractParamJsonName, parseNpbind } from "../lib/ingest/param.js";
import { parseSessions } from "../lib/ingest/sessions.js";
import {
  buildSyntheticSfo,
  buildSyntheticT2pd,
  FIXED_NOW_MS,
  makeFakeStore,
  makeRequest,
  putObjectInStore,
  TEST_TOKEN,
  unixMsToRtcTick,
} from "./helpers.mjs";

test("T2PD parser handles page-boundary straddle, duplicate IDs (later wins), and bad digest warning", () => {
  const tsEarned0 = unixMsToRtcTick(Date.UTC(2026, 10, 20, 12, 0, 0));
  const tsEarned1 = unixMsToRtcTick(Date.UTC(2026, 10, 21, 15, 30, 0));

  const buf = buildSyntheticT2pd({
    defs: [
      { id: 0, gradeNum: 1 },
      { id: 1, gradeNum: 2 },
      { id: 2, gradeNum: 4 },
    ],
    trophies: [
      { id: 0, earned: false, ts1: 0n, ts2: 0n },
      { id: 1, earned: true, ts1: 0n, ts2: tsEarned1 },
      // Later copy of trophy 0 overrides earlier copy
      { id: 0, earned: true, ts1: tsEarned0, ts2: 0n },
    ],
    straddlePageBoundary: true,
    corruptPageDigest: 0,
  });

  const parsed = parseT2pd(buf);
  assert.equal(parsed.ok, true);
  assert.ok(parsed.warnings.some((w) => w.includes("digest mismatch")));
  assert.equal(parsed.defs.get(0).grade, "platinum");
  assert.equal(parsed.defs.get(1).grade, "gold");
  assert.equal(parsed.defs.get(2).grade, "bronze");

  assert.equal(parsed.trophies.get(0).earned, true);
  assert.equal(parsed.trophies.get(0).earnedAt, "2026-11-20T12:00:00.000Z");
  assert.equal(parsed.trophies.get(1).earned, true);
  assert.equal(parsed.trophies.get(1).earnedAt, "2026-11-21T15:30:00.000Z");
});

test("tolerant tropconf/tropmeta extractor and trophy icon mapper", () => {
  const conf = extractTropConf({
    trophySetName: "测试游戏",
    nested: {
      trophies: [
        { trophyId: "000", trophyType: "P", hidden: "no", trophyGroupId: "000" },
        { trophyId: 1, grade: "gold", isHidden: true, groupId: "001" },
      ],
    },
  });
  assert.equal(conf.defs.size, 2);
  assert.equal(conf.defs.get(0).grade, "platinum");
  assert.equal(conf.defs.get(1).grade, "gold");
  assert.equal(conf.defs.get(1).hidden, true);
  assert.equal(conf.setName, "测试游戏");
  assert.ok(conf.debugKeys.includes("trophyId"));

  const meta = extractTropMeta({
    groups: [
      {
        trophies: [
          { id: 0, name: "白金大师", detail: "解锁所有奖杯" },
          { id: 1, trophyName: "隐藏结局", description: "秘密条件" },
        ],
      },
    ],
  });
  assert.equal(meta.texts.get(0).name, "白金大师");
  assert.equal(meta.texts.get(1).detail, "秘密条件");

  const mapped = mapTrophyIcons([
    { entry: "ICON0.PNG", status: "ok", chunks: [{ h: "aa".repeat(32), n: 10, z: 0 }] },
    { entry: "TROP000.PNG", status: "ok", chunks: [{ h: "bb".repeat(32), n: 10, z: 0 }] },
    { entry: "TROP001.PNG", status: "ok", chunks: [{ h: "cc".repeat(32), n: 10, z: 0 }] },
  ]);
  assert.equal(mapped.setIcon, "aa".repeat(32));
  assert.equal(mapped.trophyIcons.get(0), "bb".repeat(32));
  assert.equal(mapped.trophyIcons.get(1), "cc".repeat(32));
});

test("SFO, param.json, and npbind parsers", () => {
  const sfoBuf = buildSyntheticSfo({
    TITLE: "Bloodborne",
    MAINTITLE: "血源诅咒",
    SUBTITLE: "猎人梦境",
    DETAIL: "第 3 章",
    ATTRIBUTE: 32,
  });
  const sfo = parseSfo(sfoBuf);
  assert.equal(sfo.ok, true);
  assert.equal(sfo.entries.TITLE, "Bloodborne");
  assert.equal(sfo.entries.MAINTITLE, "血源诅咒");
  assert.equal(sfo.entries.ATTRIBUTE, 32);

  const name = extractParamJsonName({
    localizedParameters: {
      defaultLanguage: "en-US",
      "en-US": { titleName: "Astro Bot" },
      "zh-Hans": { titleName: "宇宙机器人" },
    },
  });
  assert.equal(name, "宇宙机器人");

  const npwrs = parseNpbind(Buffer.from("\0\x01NPWR24170_00\0\0NPWR24170_00\0NPWR99999_00", "latin1"));
  assert.deepEqual(npwrs, ["NPWR24170_00", "NPWR99999_00"]);
});

test("sessions pairing handles Start/End, RtcTick fallback, midnight Shanghai split, and filters invalid/dialog", () => {
  // 2026-11-30 23:50:00+08:00 -> 2026-12-01 00:10:00+08:00 (20 min = 1200s across Shanghai midnight)
  const start1 = "2026-11-30T15:50:00.00Z";
  const end1 = "2026-11-30T16:10:00.00Z";

  // Missing Start row: derive start from appSessionId RtcTick (15m = 900s before end2)
  const end2Ms = Date.UTC(2026, 11, 1, 2, 0, 0);
  const start2Tick = unixMsToRtcTick(end2Ms - 900 * 1000);

  const rows = [
    // Valid paired session crossing Asia/Shanghai midnight
    {
      record_id: "1",
      event_id: "ApplicationSessionStart",
      created_date: start1,
      log: JSON.stringify({ appCategoryType: "ps5_native_game", appSessionId: "s1", appTitleId: "PPSA21567" }),
    },
    {
      record_id: "2",
      event_id: "ApplicationSessionEnd",
      created_date: end1,
      log: JSON.stringify({ appCategoryType: "ps5_native_game", appSessionId: "s1", appTitleId: "PPSA21567", fgTime: [1200] }),
    },
    // Missing start row, RtcTick fallback
    {
      record_id: "3",
      event_id: "ApplicationSessionCrash",
      created_date: new Date(end2Ms).toISOString(),
      log: JSON.stringify({ appCategoryType: "ps4_game", appSessionId: start2Tick.toString(), appTitleId: "CUSA08392" }),
    },
    // Dialog / NPXS should be ignored
    {
      record_id: "4",
      event_id: "ApplicationSessionEnd",
      created_date: end1,
      log: JSON.stringify({ appCategoryType: "ps5_common_dialog", appSessionId: "s1", appTitleId: "NPXS40093", totalFgTime: 500 }),
    },
    // >24h session should be dropped
    {
      record_id: "5",
      event_id: "ApplicationSessionStart",
      created_date: "2026-11-28T00:00:00Z",
      log: JSON.stringify({ appCategoryType: "ps5_native_game", appSessionId: "s_long", appTitleId: "PPSA21567" }),
    },
    {
      record_id: "6",
      event_id: "ApplicationSessionEnd",
      created_date: "2026-11-29T01:00:00Z",
      log: JSON.stringify({ appCategoryType: "ps5_native_game", appSessionId: "s_long", appTitleId: "PPSA21567" }),
    },
  ];

  const res = parseSessions(rows, FIXED_NOW_MS);
  const ps5 = res.byTitle.get("PPSA21567");
  assert.equal(ps5.sessions.length, 1);
  assert.equal(ps5.sessions[0].durationSec, 1200);
  const nov30 = ps5.dailyTotals.find((d) => d.date === "2026-11-30");
  const dec01 = ps5.dailyTotals.find((d) => d.date === "2026-12-01");
  assert.equal(nov30.seconds, 600);
  assert.equal(dec01.seconds, 600);

  const ps4 = res.byTitle.get("CUSA08392");
  assert.equal(ps4.sessions.length, 1);
  assert.equal(ps4.sessions[0].durationSec, 900);
  assert.equal(ps4.sessions[0].crash, true);
});

test("sync -> ingest builds view/*, enforces 3-snapshot retention + GC, and reingest works", async () => {
  const store = makeFakeStore();
  const env = { PS5_UPLOAD_TOKEN: TEST_TOKEN };

  const appDbObj = await putObjectInStore(
    store,
    Buffer.from(
      JSON.stringify({
        tbl_iconinfo_0513995993: [
          {
            titleId: "PPSA21567",
            titleName: "Black Myth: Wukong",
            playedTimeOnConsole: 7260,
            lastPlayedDateOnConsole: "2026-11-26 13:48:25.000",
          },
          {
            titleId: "NPXS40037",
            titleName: "PlayStation Plus",
            playedTimeOnConsole: 100,
          },
        ],
      })
    )
  );

  const sessionsObj = await putObjectInStore(
    store,
    Buffer.from(
      JSON.stringify([
        {
          record_id: "10",
          event_id: "ApplicationSessionStart",
          created_date: "2026-11-26T13:32:41.00Z",
          log: JSON.stringify({ appCategoryType: "ps5_native_game", appSessionId: "1001", appTitleId: "PPSA21567" }),
        },
        {
          record_id: "11",
          event_id: "ApplicationSessionEnd",
          created_date: "2026-11-26T13:48:25.00Z",
          log: JSON.stringify({ appCategoryType: "ps5_native_game", appSessionId: "1001", appTitleId: "PPSA21567", fgTime: [922] }),
        },
      ])
    )
  );

  const paramJsonObj = await putObjectInStore(
    store,
    Buffer.from(
      JSON.stringify({
        localizedParameters: {
          defaultLanguage: "en-US",
          "en-US": { titleName: "Black Myth: Wukong" },
          "zh-Hans": { titleName: "黑神话：悟空" },
        },
      })
    )
  );
  const iconObj = await putObjectInStore(store, Buffer.from("fake-png-icon"));
  const npbindObj = await putObjectInStore(store, Buffer.from("NPWR24170_00", "latin1"));
  const tropConfObj = await putObjectInStore(
    store,
    Buffer.from(
      JSON.stringify({
        trophies: [
          { trophyId: 0, grade: "P", hidden: false },
          { trophyId: 1, grade: "G", hidden: true },
        ],
      })
    )
  );
  const tropMetaObj = await putObjectInStore(
    store,
    Buffer.from(
      JSON.stringify({
        trophies: [
          { trophyId: 0, name: "全成就", detail: "获得全部奖杯" },
          { trophyId: 1, name: "秘密Boss", detail: "击败隐藏Boss" },
        ],
      })
    )
  );
  const t2pdObj = await putObjectInStore(
    store,
    buildSyntheticT2pd({
      defs: [
        { id: 0, gradeNum: 1 },
        { id: 1, gradeNum: 2 },
      ],
      trophies: [
        { id: 0, earned: true, ts1: unixMsToRtcTick(Date.UTC(2026, 10, 26, 14, 0, 0)), ts2: 0n },
        { id: 1, earned: false, ts1: 0n, ts2: 0n },
      ],
    })
  );
  const tropIcon0 = await putObjectInStore(store, Buffer.from("trop0-png"));

  const metaManifest = {
    schema: "ps5stats.sync/1",
    phase: "meta",
    tool: "ps5stats",
    version: "1.0.0",
    generated_at_unix: Math.floor(FIXED_NOW_MS / 1000),
    console: { fw: "11.60", fw_hex: "0x11600005" },
    users: [{ uid: "1ea2f4d9", name: "Jim" }],
    files: [
      { path: "virtual:app_db.json", kind: "app_db_rows", status: "ok", chunks: [appDbObj] },
      { path: "virtual:sessions.json", kind: "sessions", status: "ok", chunks: [sessionsObj] },
      { path: "/user/appmeta/PPSA21567/param.json", kind: "app_param_json", title_id: "PPSA21567", status: "ok", chunks: [paramJsonObj] },
      { path: "/user/appmeta/PPSA21567/icon0.png", kind: "app_icon", title_id: "PPSA21567", status: "ok", chunks: [iconObj] },
      { path: "/system_data/priv/appmeta/PPSA21567/npbind.dat", kind: "npbind", title_id: "PPSA21567", status: "ok", chunks: [npbindObj] },
      { path: "/user/trophy2/nobackup/conf/NPWR24170_00/TROPHY.UCP", kind: "trophy_conf", npwr: "NPWR24170_00", entry: "tropconf.json", status: "ok", chunks: [tropConfObj] },
      { path: "/user/trophy2/nobackup/conf/NPWR24170_00/TROPHY.UCP", kind: "trophy_meta", npwr: "NPWR24170_00", entry: "tropmeta_zh-Hans.json", status: "ok", chunks: [tropMetaObj] },
      { path: "/user/trophy2/nobackup/conf/NPWR24170_00/TROPHY.UCP", kind: "trophy_icon", npwr: "NPWR24170_00", entry: "TROP000.PNG", status: "ok", chunks: [tropIcon0] },
      { path: "/user/home/1ea2f4d9/trophy2/nobackup/data/NPWR24170_00/TRPTITLE.DAT", kind: "trophy_progress", npwr: "NPWR24170_00", uid: "1ea2f4d9", status: "ok", chunks: [t2pdObj] },
      { path: "/user/home/1ea2f4d9/trophy/data/NPWR13872_00/trophy.img", kind: "trophy_ps4", npwr: "NPWR13872_00", uid: "1ea2f4d9", status: "ok", chunks: [] },
    ],
  };

  const metaUploadRes = await handleUpload(
    makeRequest("https://ps.metrolabs.mobi/api/ps5/upload", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "X-PS5-Kind": "sync",
        "X-PS5-Upload-Id": "sync_meta_01",
      },
      body: JSON.stringify(metaManifest),
    }),
    env,
    store,
    FIXED_NOW_MS
  );
  assert.equal(metaUploadRes.status, 200);
  const metaUploadBody = await metaUploadRes.json();
  assert.equal(metaUploadBody.ingest.ok, true);
  assert.equal(metaUploadBody.ingest.games, 2); // PPSA21567 + unmatched PS4 NPWR13872_00

  const gamesView = await store.get("view/games.json", { type: "json" });
  const wukong = gamesView.games.find((g) => g.titleId === "PPSA21567");
  assert.equal(wukong.name, "黑神话：悟空");
  assert.equal(wukong.playtimeSec, 7260);
  assert.equal(wukong.trophies.earned, 1);
  assert.equal(wukong.trophies.total, 2);
  assert.equal(wukong.trophies.hasPlatinum, true);

  const ps4Set = gamesView.games.find((g) => g.titleId === "NPWR13872_00");
  assert.equal(ps4Set.trophies.supported, false);
  assert.equal(ps4Set.trophies.note, "PS4 奖杯暂不支持");

  const iconsView = await store.get("view/icons.json", { type: "json" });
  assert.ok(iconsView.hashes.includes(iconObj.h));
  assert.ok(iconsView.hashes.includes(tropIcon0.h));

  // Upload 4 save snapshots over time -> latest 3 kept, oldest save chunk garbage-collected
  const saveChunks = [];
  for (let i = 0; i < 4; i++) {
    const tMs = FIXED_NOW_MS + (i + 1) * 60_000;
    const chunk = await putObjectInStore(store, Buffer.from(`save-data-gen-${i}`), { nowMs: tMs });
    saveChunks.push(chunk);
    const sfoChunk = await putObjectInStore(store, buildSyntheticSfo({ MAINTITLE: "黑神话：悟空", SUBTITLE: `周目 ${i + 1}` }), { nowMs: tMs });
    const savesManifest = {
      schema: "ps5stats.sync/1",
      phase: "saves",
      tool: "ps5stats",
      version: "1.0.0",
      generated_at_unix: Math.floor(tMs / 1000),
      files: [
        {
          path: "/user/home/1ea2f4d9/savedata_prospero/PPSA21567/sdimg_Save00",
          kind: "save_image",
          uid: "1ea2f4d9",
          title_id: "PPSA21567",
          size: chunk.n,
          mtime: Math.floor(tMs / 1000),
          status: "ok",
          chunks: [chunk],
        },
        {
          path: "/user/home/1ea2f4d9/savedata_prospero_meta/user/PPSA21567/Save00.sfo",
          kind: "save_sfo",
          uid: "1ea2f4d9",
          title_id: "PPSA21567",
          size: sfoChunk.n,
          mtime: Math.floor(tMs / 1000),
          status: "ok",
          chunks: [sfoChunk],
        },
        {
          path: "/user/home/1ea2f4d9/savedata_prospero/PPSA99999/sdimg_Volatile",
          kind: "save_image",
          uid: "1ea2f4d9",
          title_id: "PPSA99999",
          size: 100,
          status: "changed_during_read",
          chunks: [],
        },
      ],
    };

    const saveRes = await handleUpload(
      makeRequest("https://ps.metrolabs.mobi/api/ps5/upload", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_TOKEN}`,
          "X-PS5-Kind": "sync",
          "X-PS5-Upload-Id": `sync_save_${i}`,
        },
        body: JSON.stringify(savesManifest),
      }),
      env,
      store,
      tMs
    );
    assert.equal(saveRes.status, 200);
  }

  const savesView = await store.get("view/saves.json", { type: "json" });
  assert.equal(savesView.saves.length, 1); // PPSA99999 was skipped due to changed_during_read
  assert.equal(savesView.saves[0].snapshotCount, 3);
  assert.equal(savesView.saves[0].snapshots[0].sfo.subtitle, "周目 4");

  // Oldest save chunk was GC'd, newest 3 remain
  assert.equal(await store.get(`obj/${saveChunks[0].h}`), null);
  assert.equal(await store.get(`objmeta/${saveChunks[0].h}.json`), null);
  assert.ok(await store.get(`obj/${saveChunks[3].h}`, { type: "arrayBuffer" }));

  // Reingest endpoint works
  const reingestRes = await handleReingest(
    makeRequest("https://ps.metrolabs.mobi/api/ps5/reingest", {
      method: "POST",
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    }),
    env,
    store,
    FIXED_NOW_MS + 300_000
  );
  assert.equal(reingestRes.status, 200);
  const reingestBody = await reingestRes.json();
  assert.equal(reingestBody.ok, true);
  assert.equal(reingestBody.ingest.games, 2);
});
