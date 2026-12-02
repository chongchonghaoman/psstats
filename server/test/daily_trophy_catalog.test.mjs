import test from "node:test";
import assert from "node:assert/strict";
import config from "../edgeone.json" with {type: "json"};
import { handleTrophySchedule } from "../cloud-functions/api/cron/trophy-catalog.js";
import { refreshDailyCatalog as refreshWithDirectory, dailyCatalogKey, dailyStatusKey } from "../lib/trophies/daily.js";
import { attachTrophyMetadata } from "../lib/trophies/catalog.js";
import { bundledCatalogs } from "../lib/trophies/bundled.js";
import { fetchCatalog } from "../lib/trophies/psray.js";
import { FIXED_NOW_MS, makeFakeStore } from "./helpers.mjs";

const pack = "NPWR31606_00", other = "NPWR90005_00";
const game = (titleId, npwr, name) => ({titleId, npwr, name, platform: "ps5", trophies: {total: 21}});
const setLibrary = (store, games) => store.set("view/games.json", JSON.stringify({games}));
const read = (store, key) => store.get(key, {type: "json"});
const refreshDailyCatalog = (store, options) => refreshWithDirectory(store, {
  readPage: async () => ({games:[{npwr:pack}],page:1,perPage:24,total:40000,totalPages:1667}), ...options
});
const oneRow = {npwr: other, psrayId: 90005, language: "zh-Hans", rows: {0:{name: "测试奖杯", grade: "gold"}}};

test("daily job uses the filtered live library, publishes fresh data over the bundle, and resumes a partial day", async () => {
  const store = makeFakeStore();
  let now = FIXED_NOW_MS, version = 1;
  const games = [
    game("PPSA08560", pack, "双影奇境"), game("PPSA08888", pack, "同奖杯组"),
    {...game("CUSA12345", other, "新游戏"), platform:"ps4", trophies:{supported:false,total:0}}, game("PPSA12346", "NPWR91111_00", "YouTube"),
    {...game("NPWR39404_00","NPWR39404_00","NPWR39404_00"), trophyOnly:true},
    {...game("CUSA11111",null,"缺少奖杯组编号"), platform:"ps4"}
  ];
  await setLibrary(store, games);
  let failOther = true;
  const calls = [];
  const retrieve = async (id, options) => {
    calls.push(id);
    if (id === other) {
      assert.equal(options.platform,"PS4");
      if (failOther) throw new Error("provider outage");
      return oneRow;
    }
    assert.equal(id, pack);
    assert.equal(options.knownId, 31582);
    const data = structuredClone(bundledCatalogs[pack]);
    data.rows[11].name = "发布方修订 " + version;
    return data;
  };
  const run = () => refreshDailyCatalog(store, {clock:() => now, retrieve});
  const first = await run();
  assert.equal(first.status, "partial");
  assert.equal(first.sets, 2);
  assert.equal(first.trophies, 21);
  assert.equal(first.referenceDirectory.sets, 40000);
  assert.equal(calls.filter(id => id === pack).length, 1);
  assert.equal(await read(store, dailyCatalogKey(other)), null);
  const input = {platform: "ps5", npwr: pack, trophies:{list:[{id:11, grade:"silver", name:"奖杯 #11", earned:true, earnedAt:"2026-11-23T17:25:24Z"}]}};
  const shown = await attachTrophyMetadata(input, store, {now, fetchImpl:() => {throw new Error("not expected");}});
  assert.equal(shown.trophies.list[0].name, "发布方修订 1");
  assert.equal(shown.trophies.list[0].earnedAt, input.trophies.list[0].earnedAt);
  failOther = false;
  const retry = await run();
  assert.deepEqual([retry.status, retry.refreshed, retry.alreadyCurrent, retry.trophies], ["ok",1,1,22]);
  assert.deepEqual(await read(store,dailyStatusKey), retry);
  const repeated = await run();
  assert.equal(repeated.alreadyCurrent,2);
  assert.equal(calls.length,3);
  now += 86400000; version = 2; failOther = true;
  const nextDay = await run();
  assert.equal(nextDay.refreshed, 1);
  assert.deepEqual((await read(store, dailyCatalogKey(other))).catalog, oneRow);
  assert.equal((await read(store,dailyCatalogKey(pack))).catalog.rows[11].name, "发布方修订 2");
  assert.deepEqual((await read(store,"view/games.json")).games, games);
  now += 86400000;
  const incomplete = await refreshDailyCatalog(store, {clock:()=>now, retrieve:async id => id === other ? null : {...bundledCatalogs[pack],rows:{}}});
  assert.deepEqual(incomplete.results.map(item=>item.state), ["incomplete", "unlisted"]);
  assert.equal((await read(store,dailyCatalogKey(pack))).catalog.rows[11].name, "发布方修订 2");
  await setLibrary(store, [...games, game("PPSA55555","NPWR95555_00","后来同步的游戏")]);
  const expanded = await refreshDailyCatalog(store,{clock:()=>now,retrieve:async()=>null});
  assert.equal(expanded.sets, 3);
});

test("an unavailable library records a failed run instead of reporting an empty success", async () => {
  const store = makeFakeStore();
  const result = await refreshDailyCatalog(store);
  assert.equal(result.status, "failed");
  assert.equal(result.referenceDirectory.state, "refreshed");
  assert.deepEqual(await read(store,dailyStatusKey),result);
});

test("the daily platform callback requires its private, job-specific ticket", async () => {
  const task = config.schedules[0];
  assert.deepEqual([task.path, task.method, task.timezone, task.cron], ["/api/cron/trophy-catalog","POST","Asia/Shanghai","30 11 * * *"]);
  const ticket = "d".repeat(64);
  let runs = 0;
  const run = () => {runs++; return {status:"ok", finishedAt:"2026-12-01T03:30:00Z", sets:0,trophies:0};};
  const req = body => new Request("https://ps.example/api/cron/trophy-catalog",{method:"POST",body:JSON.stringify(body)});
  assert.equal((await handleTrophySchedule(req({ticket}), "", run)).status, 503);
  assert.equal((await handleTrophySchedule(req({ticket:"e".repeat(64)}), ticket, run)).status, 403);
  assert.equal((await handleTrophySchedule(new Request("https://ps.example"), ticket, run)).status, 405);
  assert.equal(runs,0);
  assert.equal((await handleTrophySchedule(req({ticket}), ticket, run)).status, 200);
  assert.equal(runs,1);
  assert.equal((await handleTrophySchedule(req({ticket}), ticket, () => ({status:"partial"}))).status, 503);
});

test("daily refresh can rediscover a PSRay set after its lookup ID changes", async () => {
  const urls=[];
  const fetchImpl = async url => {
    urls.push(new URL(url).pathname);
    if (urls.length === 1) return new Response("",{status:404});
    if (urls.length === 2) return Response.json({data:[{id:321,np_communication_id:other,platform:["PS5"]}]});
    return Response.json({data:{
      trophy_set:{id:321,np_communication_id:other,platform:["PS5"],default_language:"en-US"},
      display_language:"en-US",available_languages:[{source:"official",language_code:"en-US"}],
      groups:[{psn_group_id:"default",trophies:[{psn_trophy_id:0,np_communication_id:other,psn_group_id:"default",type:"gold",is_hidden:false,name:"A"}]}]
    }});
  };
  assert.equal((await fetchCatalog(other,{fetchImpl,knownId:111})).psrayId,321);
  assert.deepEqual(urls,["/trophies/111","/trophies","/trophies/321"]);
});
