import test from "node:test";
import assert from "node:assert/strict";
import {MAX_PARTIAL_BYTES, normalizePartial} from "../lib/memberProfile.js";
import {handlePairing} from "../lib/deviceHandlers.js";
import {handleDeviceSync, handleMemberProfile} from "../lib/profileHandlers.js";
import {createSessionToken} from "../lib/viewAuth.js";
import {saveProfile, savePartial, latestProfile} from "../lib/memberStore.js";
import {makeFakeStore, FIXED_NOW_MS as now} from "./helpers.mjs";

const a={kind:"member",id:"a".repeat(32),username:"A"};
const b={kind:"member",id:"b".repeat(32),username:"B"};
const iso=t=>new Date(now+t).toISOString();
const game=(id="PPSA12345", sec=10)=>({titleId:id,name:"Real Game",platform:"ps5",playtimeSec:sec});
const partial=(t, games=[game()])=>({schema:"ps5stats.playtime/1",capturedAt:iso(t),games});
const full=(t, games=[{...game(),trophies:{supported:true,total:1,earned:1,counts:{platinum:0,gold:0,silver:1,bronze:0},list:[{id:1,grade:"silver",earned:true}]},sessions:[{start:iso(-100),end:iso(-50),durationSec:50}]}])=>({schema:"ps5stats.profile/1",capturedAt:iso(t),profileName:"A",games});

test("partial revisions are account isolated and merge newer playtime only",async()=>{
  const s=makeFakeStore();
  await saveProfile(s,a,full(0),now); await saveProfile(s,b,full(0,[game("PPSA54321",8)]),now);
  await savePartial(s,a,partial(100,[game("PPSA12345",99),game("PPSA99999",4)]),now);
  await savePartial(s,a,partial(50,[game("PPSA12345",2)]),now);
  const pa=await latestProfile(s,a), pb=await latestProfile(s,b);
  assert.equal(pa.games.find(g=>g.titleId==="PPSA12345").playtimeSec,99);
  assert.equal(pa.games.find(g=>g.titleId==="PPSA12345").trophies.total,1);
  assert.equal(pa.games.find(g=>g.titleId==="PPSA12345").sessions.length,1);
  assert.equal(pa.capturedAt,iso(100));
  assert.equal(pa.games.find(g=>g.titleId==="PPSA99999").playtimeSec,4);
  assert.equal(pb.games[0].playtimeSec,8);
  assert.equal([...s.data].filter(([k])=>k.includes(a.id)).length>0,true);
  assert.equal([...s.data].some(([k])=>k.includes(b.id)&&k.includes("partial")),false);
});

test("partial-only and replayed or older uploads are safe",async()=>{
  const s=makeFakeStore();
  assert.equal((await savePartial(s,a,partial(100),now)).status,200);
  assert.equal((await savePartial(s,a,partial(100),now)).status,200);
  assert.equal((await savePartial(s,a,partial(50),now)).status,409);
  assert.equal((await latestProfile(s,a)).games[0].playtimeSec,10);
});

test("partial schema rejects extras, invalid IDs, apps, empty effective sets and oversized payloads",()=>{
  assert.throws(()=>normalizePartial({...partial(0),extra:true}));
  assert.throws(()=>normalizePartial(partial(0,[{...game(),titleId:"NPWR12345_00"}])));
  assert.throws(()=>normalizePartial(partial(0,[{...game(),name:"YouTube"}])));
  assert.throws(()=>normalizePartial(partial(0,[])));
  assert.throws(()=>normalizePartial(partial(0,[{...game(),name:"x".repeat(513)}])));
  assert.throws(()=>normalizePartial(partial(0,[game(),game()])));
});

test("device body limits apply to raw JSON with and without a size hint", async () => {
  const store = makeFakeStore();
  const env = {PS5_SESSION_SECRET: "size-fixture-private-session-signing-secret"};
  const account = {...a, loginId: "1".repeat(16)};
  const cookie = "ps5s=" + createSessionToken(env.PS5_SESSION_SECRET, now, account);
  const post = (body, headers = {}) => new Request("https://ps.metrolabs.mobi/api/test", {
    method: "POST", headers: {"content-type": "application/json", ...headers}, body
  });
  const call = (action, data, headers) => handlePairing(action, post(JSON.stringify(data), headers), env, store, now);
  const start = await (await call("start", {})).json();
  assert.equal((await call("approve", {userCode: start.userCode}, {cookie})).status, 200);
  const {token} = await (await call("poll", {deviceCode: start.deviceCode})).json();
  const json = JSON.stringify(partial(0));
  assert.equal((await handleMemberProfile(post(json, {cookie}), env, store, now)).status, 400);
  for (const hint of [{}, {"x-ps5stats-sync": "playtime"}]) {
    const headers = {...hint, authorization: "Bearer " + token};
    const send = body => handleDeviceSync(post(body, headers), env, store, now);
    assert.equal((await send(json.padEnd(MAX_PARTIAL_BYTES + 1, " "))).status, 413);
    assert.equal((await send(json.padEnd(MAX_PARTIAL_BYTES, " "))).status, 200);
    assert.equal((await send(JSON.stringify({...partial(1), accountId: b.id}))).status, 400);
  }
});

test("a complete profile wins at the same instant and newer playtime preserves its exact award history", async () => {
  const store = makeFakeStore();
  await Promise.all([savePartial(store, a, partial(0, [game("PPSA12345", 20)]), now),
    saveProfile(store, a, full(0), now)]);
  assert.equal((await latestProfile(store, a)).games[0].playtimeSec, 10);
  await Promise.all([savePartial(store, a, partial(40, [game("PPSA12345", 40)]), now),
    savePartial(store, a, partial(80, [game("PPSA12345", 80)]), now)]);
  const merged = await latestProfile(store, a);
  assert.equal(merged.capturedAt, iso(80));
  assert.equal(merged.games[0].playtimeSec, 80);
  assert.deepEqual(merged.games[0].trophies, full(0).games[0].trophies);
  assert.deepEqual(merged.games[0].sessions, full(0).games[0].sessions);
  await saveProfile(store, a, full(100), now);
  assert.equal((await latestProfile(store, a)).capturedAt, iso(100));
  assert.equal((await latestProfile(store, a)).games[0].playtimeSec, 10);
});
