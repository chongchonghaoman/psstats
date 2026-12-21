import test from "node:test";
import assert from "node:assert/strict";
import { attachTrophyMetadata } from "../lib/trophies/catalog.js";
import { createPairing, approvePairing, pollPairing } from "../lib/devicePairing.js";
import { handleDeviceMerge } from "../lib/deviceMerge.js";
import { handleViewGame, handleViewJson } from "../lib/viewHandlers.js";
import { createSessionToken } from "../lib/viewAuth.js";
import { makeFakeStore, FIXED_NOW_MS as now } from "./helpers.mjs";

const env = { PS5_SESSION_SECRET: "isolated-ps4-history-merge-test-secret-012345" };
const account = { kind: "member", id: "c".repeat(32), loginId: "C".repeat(16), username: "PlayerC" };
const base = "https://ps.metrolabs.mobi/api/";
const iso = dt => new Date(now + dt).toISOString();

function mockPsrayFetch(npwr, setId, name, rowsSpec) {
  return async (url) => {
    const u = new URL(url);
    assert.equal(u.hostname, "api.psray.net");
    if (u.pathname === "/trophies") {
      return Response.json({
        data: [{ id: setId, np_communication_id: npwr, platform: ["PS4"], default_language: "en-US" }]
      });
    }
    return Response.json({
      data: {
        trophy_set: { id: setId, np_communication_id: npwr, platform: ["PS4"], default_language: "en-US" },
        display_language: "en-US",
        available_languages: [{ language_code: "en-US", source: "official" }],
        groups: [{
          psn_group_id: "default",
          trophies: rowsSpec.map(([id, type, tname]) => ({
            id: 5000 + id,
            psn_trophy_id: id,
            np_communication_id: npwr,
            psn_group_id: "default",
            type,
            name: tname,
            detail: `${tname} detail`,
            is_hidden: false,
            icon_url: null
          }))
        }]
      }
    });
  };
}

test("attachTrophyMetadata resolves PS4 unknown grades, recomputes counts, and backfills unearned catalog rows", async () => {
  const store = makeFakeStore();
  const npwr = "NPWR10824_00";
  const fetchImpl = mockPsrayFetch(npwr, 777, "BioShock Infinite", [
    [0, "platinum", "Platinum"],
    [1, "bronze", "Written in the Clouds"],
    [2, "silver", "Sightseer"],
    [3, "gold", "Auld Lang Syne"]
  ]);
  const partialGame = {
    titleId: "CUSA03980",
    name: "BioShock Infinite",
    platform: "ps4",
    npwr,
    trophies: {
      supported: true,
      earned: 2,
      total: 2,
      counts: { platinum: 0, gold: 0, silver: 0, bronze: 0 },
      list: [
        { id: 1, grade: "unknown", earned: true, earnedAt: "2026-10-17T18:39:58Z" },
        { id: 3, grade: "unknown", earned: true, earnedAt: "2026-10-17T20:00:00Z" }
      ]
    }
  };
  const enriched = await attachTrophyMetadata(partialGame, store, { now, fetchImpl });
  assert.equal(enriched.trophies.total, 4);
  assert.equal(enriched.trophies.earned, 2);
  assert.equal(enriched.trophies.progress, 50);
  assert.deepEqual(enriched.trophies.counts, { platinum: 0, gold: 1, silver: 0, bronze: 1 });
  assert.equal(enriched.trophies.hasPlatinum, true);
  assert.equal(enriched.trophies.list.find(t => t.id === 1).name, "Written in the Clouds");
  assert.equal(enriched.trophies.list.find(t => t.id === 2).earned, false);
});

test("deviceMerge enriches PS4 grades into library summary and increments dailyPlaytime & sessions past 90/200 caps", async () => {
  const store = makeFakeStore();
  const start = await createPairing(store, env, now);
  assert.equal((await approvePairing(store, env, start.userCode, account, now)).ok, true);
  const { token } = await pollPairing(store, env, start.deviceCode, now);

  const npwr = "NPWR13872_00";
  const fetchImpl = mockPsrayFetch(npwr, 888, "NieR:Automata", [
    [0, "platinum", "Final Words"],
    [1, "bronze", "Resuscitated Body"],
    [2, "gold", "Information Master"]
  ]);

  const makeDays = (offsetDays, count, sec) => Array.from({ length: count }, (_, i) => ({
    date: new Date(Date.UTC(2026, 0, 1 + offsetDays + i)).toISOString().slice(0, 10),
    seconds: sec
  }));
  const makeSessions = (startIdx, count) => Array.from({ length: count }, (_, i) => {
    const idx = startIdx + i;
    return { start: iso(-86400000 + idx * 10000), end: iso(-86400000 + idx * 10000 + 3000), durationSec: 3 };
  });

  const payload1 = {
    schema: "ps5stats.profile/1",
    capturedAt: iso(-5000),
    profileName: "PlayerC",
    games: [{
      titleId: "CUSA08392",
      name: "NieR:Automata",
      platform: "ps4",
      playtimeSec: 3600,
      npwr,
      dailyPlaytime: makeDays(0, 110, 600),
      sessions: makeSessions(0, 220),
      trophies: {
        supported: true,
        earned: 2,
        total: 3,
        counts: { platinum: 0, gold: 0, silver: 0, bronze: 0 },
        list: [
          { id: 0, grade: "unknown", earned: false },
          { id: 1, grade: "unknown", earned: true, earnedAt: iso(-30000) },
          { id: 2, grade: "unknown", earned: true, earnedAt: iso(-20000) }
        ]
      }
    }],
    clockV1: { CUSA08392: 100 }
  };

  const mergeCall = async (body) => {
    const res = await handleDeviceMerge(new Request(base + "device/merge", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(body)
    }), env, store, now, { enrichCatalog: true, fetchImpl });
    assert.equal(res.status, 200);
    return res.json();
  };

  await mergeCall(payload1);

  const payload2 = {
    ...payload1,
    capturedAt: iso(-2000),
    games: [{
      ...payload1.games[0],
      dailyPlaytime: [{ date: "2026-01-01", seconds: 1200 }, ...makeDays(110, 20, 400)],
      sessions: makeSessions(210, 30)
    }]
  };
  await mergeCall(payload2);

  const gamesRes = await handleViewJson(new Request(base + "view/games", {
    headers: { cookie: "ps5s=" + createSessionToken(env.PS5_SESSION_SECRET, now, account) }
  }), env, store, now, "view/games.json");
  const gamesJson = await gamesRes.json();
  const nierSummary = gamesJson.games.find(g => g.titleId === "CUSA08392");
  assert.equal(nierSummary.trophies.gold, 1);
  assert.equal(nierSummary.trophies.bronze, 1);

  const detailRes = await handleViewGame(new Request(base + "view/game/CUSA08392", {
    headers: { cookie: "ps5s=" + createSessionToken(env.PS5_SESSION_SECRET, now, account) }
  }), env, store, now);
  const nier = await detailRes.json();
  assert.equal(nier.trophies.counts.gold, 1);
  assert.equal(nier.trophies.list.find(t => t.id === 2).name, "Information Master");
  assert.equal(nier.dailyPlaytime.length, 130);
  assert.equal(nier.dailyPlaytime[0].seconds, 1200);
  assert.equal(nier.sessions.length, 240);
});
