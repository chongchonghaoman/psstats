import test from "node:test";
import assert from "node:assert/strict";
import { handleViewGame } from "../cloud-functions/api/view/game/[titleId].js";
import { buildSessionCookie, createSessionToken } from "../lib/viewAuth.js";
import { attachTrophyMetadata } from "../lib/trophies/catalog.js";
import { normalizeCatalog } from "../lib/trophies/psray.js";
import { FIXED_NOW_MS, makeFakeStore, makeRequest } from "./helpers.mjs";
import { latestProfile, saveProfile } from "../lib/memberStore.js";
import { normalizeProfile } from "../lib/memberProfile.js";
const fixtureMember = {kind:"member",id:"1".repeat(32),loginId:"A".repeat(16),username:"fixture"};

test("a previously synced game gets its PSN names by ID with its original unlock history", async () => {
  const store = makeFakeStore();
  const env = { PS5_SESSION_SECRET: "throwaway-view-test-secret-1234567890" };
  const titleId = "PPSA08560";
  const earnedAt = "2026-11-23T17:25:24.000Z";
  const list = [12, 15, 0, 11].map(id => ({
    id, name: `奖杯 #${id}`, grade: ({0: "platinum", 15: "gold"})[id] || "silver",
    earned: id === 11, earnedAt: id === 11 ? earnedAt : null, hidden: false, icon: null
  }));
  const game = {titleId, name:"Fixture game", npwr:"NPWR31606_00", platform:"ps5", trophies:{supported:true, list, total:4, earned:1}};
  const profile = normalizeProfile({schema:"ps5stats.profile/1",capturedAt:new Date(FIXED_NOW_MS).toISOString(),
    profileName:"fixture",games:[game]});
  assert.equal((await saveProfile(store, fixtureMember, profile, FIXED_NOW_MS)).status,200);
  const request = makeRequest(`https://ps.metrolabs.mobi/api/view/game/${titleId}`, {
    headers: { Cookie: buildSessionCookie(createSessionToken(env.PS5_SESSION_SECRET, FIXED_NOW_MS, fixtureMember)).split(";")[0] }
  });
  const response = await handleViewGame(request, env, store, FIXED_NOW_MS);
  assert.equal(response.status, 200);
  const { trophies } = await response.json();
  const byId = Object.fromEntries(trophies.list.map(row => [row.id, row]));
  assert.equal(byId[11].name, "吹呀吹呀吹");
  assert.equal(byId[12].name, "机器人革命");
  assert.equal(byId[0].name, "双人成行");
  assert.equal(byId[11].earnedAt, earnedAt);
  assert.equal(byId[12].earned, false);
  assert.equal(byId[15].hidden, true);
  assert.ok(byId[11].detail);
  assert.match(byId[11].iconUrl, /^https:\/\/psnobj\.prod\.dl\.playstation\.net\/psnobj\/NPWR31606_00\//);
  assert.deepEqual(trophies.list.map(t => t.id), [12, 15, 0, 11]);
  assert.equal(trophies.total, 4);
  assert.equal(trophies.progress, 25);
  assert.deepEqual(await latestProfile(store,fixtureMember),profile);
});

const newPack = "NPWR90001_00";
function publicSet() {
  return {
    trophy_set: {id: 345, np_communication_id: newPack, platform: ["PS5"], default_language: "en-US"},
    display_language: "zh-Hans",
    available_languages: [{language_code: "en-US", source: "official"}, {language_code: "zh-Hans", source: "community"}],
    groups: [{psn_group_id: "001", trophies: [{
      id: 900001, psn_trophy_id: 5, np_communication_id: newPack, psn_group_id: "001",
      type: "gold", name: "Publisher title", detail: "Publisher description",
      localized_name: "社区名称", localized_detail: "社区说明",
      is_hidden: false, icon_url: "https://example.org/wrong.png"
    }]}]
  };
}

test("a new PSN set is discovered by exact pack ID and cached, using only official text", async () => {
  const store = makeFakeStore();
  const game = {platform: "ps5", npwr: newPack, trophies: {total: 1, list: [
    {id: 5, grade: "gold", earned: true, earnedAt: "2026-11-12T00:00:00Z"}
  ]}};
  const calls = [];
  const fetchImpl = async (url, options) => {
    const u = new URL(url);
    assert.equal(u.hostname, "api.psray.net");
    assert.equal(options.credentials, "omit");
    assert.deepEqual(Object.keys(options.headers), ["Accept"]);
    calls.push(u);
    const data = u.pathname === "/trophies" ? [
      {id: 999, np_communication_id: "NPWR90002_00", platform: ["PS5"]},
      {id: 345, np_communication_id: newPack, platform: ["PS5"]}
    ] : publicSet();
    return Response.json({data});
  };
  const result = await attachTrophyMetadata(game, store, {now: FIXED_NOW_MS, fetchImpl});
  const row = result.trophies.list[0];
  assert.equal(calls[0].searchParams.get("q"), newPack);
  assert.equal(calls[1].pathname, "/trophies/345");
  assert.equal(result.trophies.catalog.language, "en-US");
  assert.equal(row.name, "Publisher title");
  assert.equal(row.detail, "Publisher description");
  assert.equal(row.groupId, "001");
  assert.equal(row.iconUrl, null);
  const cached = await attachTrophyMetadata(game, store, {now: FIXED_NOW_MS + 86400000, fetchImpl});
  assert.deepEqual(cached, result);
  assert.equal(calls.length, 2);

  const offline = async () => { throw new Error("Provider offline"); };
  const stale = await attachTrophyMetadata(game, store, {now: FIXED_NOW_MS + 32 * 86400000, fetchImpl: offline});
  assert.deepEqual(stale, result);
});

test("IDs are scoped to their game and ambiguous, conflicting and unknown rows cannot supply a name", async () => {
  const bad = publicSet();
  bad.groups[0].trophies.push({...bad.groups[0].trophies[0], id: 900002});
  assert.throws(() => normalizeCatalog(bad, newPack), /identity/);
  assert.throws(() => normalizeCatalog(publicSet(), "NPWR90002_00"), /identity/);
  const store = makeFakeStore();
  const games = ["NPWR31606_00", "NPWR24170_00"].map(npwr => ({npwr, platform: "ps5", trophies: {list: [
    {id: 11, grade: "silver", earned: false}, {id: 0, grade: "bronze", name: "奖杯 #0", earned: false}
  ]}}));
  const offline = async () => { throw new Error("Provider offline"); };
  const [split, astro] = await Promise.all(games.map(g => attachTrophyMetadata(g, store, {now: FIXED_NOW_MS, fetchImpl: offline})));
  assert.equal(split.trophies.list[0].name, "吹呀吹呀吹");
  assert.equal(astro.trophies.list[0].name, "无所遁形");
  assert.equal(astro.trophies.list[1].name, null);
  const unknownGame = {npwr: newPack, platform: "ps5", trophies: {list: [
    {id: 1, earned: true, name: "奖杯 #1"}, {id: 2, earned: false, name: "主机自带的名称"}
  ]}};
  const unknown = await attachTrophyMetadata(unknownGame, store, {now: FIXED_NOW_MS, fetchImpl: offline});
  assert.equal(unknown.trophies.catalog, null);
  assert.deepEqual(unknown.trophies.list.map(t => [t.name, t.earned]), [[null, true], ["主机自带的名称", false]]);
});
