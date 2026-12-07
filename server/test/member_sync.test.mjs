import test from "node:test";
import {createHmac} from "node:crypto";
import assert from "node:assert/strict";
import {handlePairing} from "../lib/deviceHandlers.js";
import {handleMemberProfile,handleDeviceSync} from "../lib/profileHandlers.js";
import {handleViewJson,handleViewGame,handleViewImg} from "../lib/viewHandlers.js";
import {saveProfile,latestProfile,mergeMemberCovers} from "../lib/memberStore.js";
import {handleActivity} from "../cloud-functions/api/view/activity.js";
import {hashPasswordScrypt,createSessionToken} from "../lib/viewAuth.js";
import {makeFakeStore,FIXED_NOW_MS as now} from "./helpers.mjs";
const site="https://ps.metrolabs.mobi", env={PS5_VIEW_PASS_HASH:hashPasswordScrypt("test-owner",{N:1024}),PS5_SESSION_SECRET:"test-pairing-and-private-snapshot-long-secret"};
const member=n=>({kind:"member",id:String(n).repeat(32),loginId:String(n).repeat(16),username:"玩家"+n});
const a=member(1),b=member(2);
function req(account,body,extra={}){
  const headers=new Headers({"Content-Type":"application/json",...extra});
  if(account) {
    const token=account==="owner"
      ? (()=>{const data=Buffer.from(JSON.stringify({exp:Math.floor(now/1000)+100})).toString("base64url");return data+"."+createHmac("sha256",env.PS5_SESSION_SECRET).update(data).digest("base64url");})()
      : createSessionToken(env.PS5_SESSION_SECRET,now,account);
    headers.set("cookie","ps5s="+token);
  }
  return new Request(site+"/api/test",{method:body===undefined?"GET":"POST",headers,body:body===undefined?undefined:JSON.stringify(body)});
}
const doc=(name="我的游戏",capturedAt=new Date(now).toISOString())=>({schema:"ps5stats.profile/1",capturedAt,profileName:"个人昵称",games:[{titleId:"PPSA12345",name,platform:"ps5",playtimeSec:7200,trophies:{supported:true,total:1,list:[{id:0,name:"初见",grade:"silver",earned:true,earnedAt:"2026-11-30T18:00:00Z"}]}}]});
test("binding requires approval and grants isolated stats upload, independent of view and owner credentials",async()=>{
  const s=makeFakeStore();
  for(const [k,v] of Object.entries({"view/summary.json":{users:[{name:"Owner confidential"}]},"view/game/PPSA12345.json":{name:"Owner title"},"view/saves.json":{saves:["Owner save"]},"view/icons.json":{hashes:["f".repeat(64)]},"catalog/private-state":{owner:true}}))
    await s.set(k,JSON.stringify(v));
  const pair=(op,account,body,time=now)=>handlePairing(op,req(account,body),env,s,time);
  const pending=await (await pair("start",null,{})).json();
  assert.match(pending.verificationUrl,/^https:\/\/ps\.metrolabs\.mobi\/#\/connect\/[A-Z2-9]{8}$/);
  const poll={deviceCode:pending.deviceCode},approve={userCode:pending.userCode};
  assert.equal((await pair("poll",null,poll)).status,202);
  assert.equal((await pair("approve","owner",approve)).status,401);
  assert.equal((await pair("approve",a,approve)).status,200);
  assert.equal((await pair("approve",b,approve)).status,409);
  const {token}=await (await pair("poll",null,poll)).json();
  const upload=data=>handleDeviceSync(req(null,data,{authorization:"Bearer "+token}),env,s,now);
  assert.equal((await upload(doc())).status,200);
  assert.equal((await upload({...doc(),games:[]})).status,400);
  assert.equal((await upload(doc("YouTube"))).status,400);
  assert.ok(!(await Promise.all([...s.data.values()].map(v=>v.toString()))).some(value=>value.includes(token)));
  assert.equal((await (await handleViewGame(req(a),env,s,now,"PPSA12345")).json()).name,"我的游戏");
  assert.equal((await handleViewGame(req(b),env,s,now,"PPSA12345")).status,404);
  assert.deepEqual((await (await handleViewJson(req(b),env,s,now,"view/summary.json")).json()).users,[{name:b.username}]);
  assert.deepEqual((await (await handleViewJson(req(b),env,s,now,"view/saves.json")).json()).saves,[]);
  assert.equal((await handleViewJson(req(b),env,s,now,"catalog/private-state")).status,404);
  assert.equal((await handleViewImg(req(b),env,s,now,"f".repeat(64))).status,404);
  assert.equal((await (await handleActivity(req(a),env,s,now)).json()).activity.trophies[0].name,"初见");
  assert.equal((await (await handleActivity(req(b),env,s,now)).json()).activity.trophies.length,0);
  assert.equal((await handleMemberProfile(req(b),env,s,now)).status,404);
  assert.equal((await handleMemberProfile(req("owner",doc()),env,s,now)).status,401);
  assert.equal((await handleMemberProfile(req(a,doc(),{origin:"https://other.example"}),env,s,now)).status,403);
  const next=await (await pair("start",null,{})).json();
  assert.equal((await pair("approve",b,{userCode:next.userCode},now+610000)).status,404);
  assert.equal((await pair("approve",a,{userCode:next.userCode})).status,200);
  assert.equal((await upload(doc())).status,401);
  const fresh=await (await pair("poll",null,{deviceCode:next.deviceCode})).json();
  assert.equal((await pair("unlink",a,{})).status,200);
  assert.equal((await handleDeviceSync(req(null,doc(),{authorization:"Bearer "+fresh.token}),env,s,now)).status,401);
  assert.equal((await (await handleMemberProfile(req(a),env,s,now)).json()).games.length,1);
});
test("immutable profile revisions keep only the newest complete document, including interleaved imports",async()=>{
  const s=makeFakeStore(), first=doc("较早",new Date(now-1000).toISOString()),last=doc("较新");
  await Promise.all([saveProfile(s,a,first,now),saveProfile(s,a,last,now)]);
  assert.equal((await latestProfile(s,a)).games[0].name,"较新");
  assert.equal((await saveProfile(s,a,first,now)).status,409);
  assert.equal((await saveProfile(s,a,last,now)).status,200);
  assert.equal([...s.data.keys()].filter(k=>k.includes("/profiles/")).length,1);
  assert.equal((await handleMemberProfile(req(a,doc("未来",new Date(now+600000).toISOString())),env,s,now)).status,400);
});

test("home overview limits the first paint while preserving full totals, rankings and account boundaries", async () => {
  const store = makeFakeStore();
  const profile = doc();
  profile.games = Array.from({length: 12}, (_, index) => ({
    ...profile.games[0], titleId: "PPSA" + (10000 + index), name: "Game " + index,
    lastPlayed: new Date(now - index * 86400000).toISOString(), playtimeSec: index * 60
  }));
  assert.equal((await handleMemberProfile(req(a, profile), env, store, now)).status, 200);
  const read = (account, key) => handleViewJson(req(account), env, store, now, "view/" + key + ".json");
  const full = await (await read(a, "overview")).json();
  const home = await (await read(a, "home")).json();
  assert.equal(full.accountId, a.id);
  assert.equal(full.games.length, 12);
  assert.equal(full.complete, true);
  assert.equal(home.complete, false);
  assert.equal(home.revision, full.revision);
  assert.deepEqual(home.summary, full.summary);
  assert.equal(home.summary.totals.games, 12);
  assert.deepEqual(home.games.map(g => g.name), ["Game 0", "Game 1", "Game 2", "Game 3", "Game 4", "Game 11"]);
  assert.ok(!full.games.some(game => game.trophies.list || game.sessions || game.dailyPlaytime));
  await mergeMemberCovers(store, a, {PPSA10000: "f".repeat(64)});
  const next = await (await read(a, "home")).json();
  assert.notEqual(next.revision, home.revision);
  assert.equal(next.games[0].icon, "f".repeat(64));
  const other = await (await read(b, "home")).json();
  assert.equal(other.accountId, b.id);
  assert.equal(other.complete, true);
  assert.deepEqual(other.games, []);
  assert.equal((await read(null, "overview")).status, 401);
});

test("device sync normalizes uncalibrated console clocks while keeping manual profile checks strict", async () => {
  const s = makeFakeStore();
  const start = await (await handlePairing("start", req(null, {}), env, s, now)).json();
  assert.equal((await handlePairing("approve", req(a, {userCode: start.userCode}), env, s, now)).status, 200);
  const {token} = await (await handlePairing("poll", req(null, {deviceCode: start.deviceCode}), env, s, now)).json();
  const push = capturedAt => handleDeviceSync(req(null, doc("游戏", capturedAt), {authorization: "Bearer " + token}), env, s, now);

  // Pre-2000 CMOS reset, +8h fast local clock, and stale 2021 offline clock all normalize to server UTC.
  for (const skewed of ["1970-01-01T00:00:00.000Z", new Date(now + 8 * 3600000).toISOString(), "2021-05-01T00:00:00.000Z"]) {
    const res = await push(skewed);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.capturedAt, new Date(now).toISOString());
    assert.equal(body.games, 1);
  }
  assert.equal((await handleViewGame(req(a), env, s, now, "PPSA12345")).status, 200);
  const longDoc = doc("游戏", new Date(now).toISOString());
  longDoc.games[0].trophies.list[0].detail = "说明".repeat(2500);
  longDoc.games[0].trophies.list[0].name = "杯".repeat(400);
  assert.equal((await handleDeviceSync(req(null, longDoc, {authorization: "Bearer " + token}), env, s, now)).status, 200);
  assert.equal((await handleMemberProfile(req(a, doc("手动未来", new Date(now + 600000).toISOString())), env, s, now)).status, 400);
});

test("anonymous reads remain unauthorized without a session secret and short secrets never expose data",async()=>{
  const s=makeFakeStore();
  await s.set("view/summary.json",JSON.stringify({secret:"owner"}));
  const noSecret=await handleViewJson(new Request(site+"/api/view/summary"),{},s,now,"view/summary.json");
  assert.equal(noSecret.status,401);
  const short=await handleViewJson(new Request(site+"/api/view/summary"),{PS5_SESSION_SECRET:"too-short"},s,now,"view/summary.json");
  assert.equal(short.status,401);
  assert.equal(await short.text(),JSON.stringify({ok:false,error:"unauthorized"}));
});
