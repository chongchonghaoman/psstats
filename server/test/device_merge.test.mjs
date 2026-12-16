import test from "node:test";
import assert from "node:assert/strict";
import {makeFakeStore, FIXED_NOW_MS as now} from "./helpers.mjs";
import {createPairing,approvePairing,pollPairing,unlinkDevice} from "../lib/devicePairing.js";
import {handleDeviceMerge} from "../lib/deviceMerge.js";
import {createSessionToken} from "../lib/viewAuth.js";
import {handleViewGame,handleViewJson} from "../lib/viewHandlers.js";
import {handleDeviceSync,handleMemberProfile} from "../lib/profileHandlers.js";
import {normalizeProfile} from "../lib/memberProfile.js";
import {saveProfile,savePartial,latestProfile,mergeMemberCovers} from "../lib/memberStore.js";

const env={PS5_SESSION_SECRET:"isolated-local-test-clock-merge-signing-secret"};
const account = c=>({kind:"member",id:c.repeat(32),loginId:c.toUpperCase().repeat(16),username:"Player "+c});
const A=account("a"), B=account("b"), G="PPSA03355", H="PPSA20447";
const iso=delta=>new Date(now+delta).toISOString();
const base="https://ps.metrolabs.mobi/api/";
const game=(t=0,id=G)=>({name:id===G ? "Hades" : "Cloud title",platform:"ps5",titleId:id,playtimeSec:t});
const profile=(games=[game()])=>({schema:"ps5stats.profile/1",profileName:"PS5 Player",games,capturedAt:iso(-5000)});
const payload=(counter,total=counter,estimated=true)=>({...profile([{...game(total),playtimeEstimated:estimated}]),clockV1:{[G]:counter}});
const request=(a,route="view/game/"+G)=>new Request(base+route,{headers:{cookie:"ps5s="+createSessionToken(env.PS5_SESSION_SECRET,now,a)}});
async function bind(s,a){
  const start=await createPairing(s,env,now);
  assert.equal((await approvePairing(s,env,start.userCode,a,now)).ok,true);
  const paired=await pollPairing(s,env,start.deviceCode,now);
  assert.ok(paired.token);
  return paired.token;
}
const send=(s,t,data)=>handleDeviceMerge(new Request(base+"device/merge",{method:"POST",
  headers:{authorization:"Bearer "+t,"content-type":"application/json"},body:JSON.stringify(data)}),env,s,now);
async function merge(s,t,data){
  const r=await send(s,t,data), result=await r.json();
  assert.equal(r.status,200,JSON.stringify(result));
  assert.equal(result.merged,true);
  return result;
}
async function read(s,a=A){
  const r=await handleViewGame(request(a),env,s,now);
  assert.equal(r.status,200);
  return r.json();
}
const keys=s=>[...s.data.keys()].filter(k=>k.includes("/profiles/"));

test("existing archive and partial + new foreground seconds reach phone, with no private counters in views or export",async()=>{
  const s=makeFakeStore(), t=await bind(s,A);
  const old=normalizeProfile({...profile([{...game(30000),lastPlayed:iso(-30000),npwr:"NPWR03055_00",
    dailyPlaytime:[{date:"2026-08-02",seconds:420}],sessions:[{start:iso(-90000),end:iso(-30000),durationSec:60}],
    trophies:{supported:true,total:2,earned:1,list:[{id:1,grade:"silver",earned:true,name:"Original",earnedAt:iso(-30000)}]}},game(900,H)]),profileName:"Keep me"});
  await saveProfile(s,A,old,now);
  await savePartial(s,A,{schema:"ps5stats.playtime/1",games:[game(36000)],capturedAt:iso(-2000)},now);
  await mergeMemberCovers(s,A,{[G]:"e".repeat(64)});
  const original=keys(s).map(k=>[k,s.data.get(k).toString()]);
  await merge(s,t,payload(0,null,false));
  assert.equal((await read(s)).playtimeSec,36000);
  const next=payload(300);
  next.games[0].trophies={supported:true,total:2,earned:1,list:[{id:1,grade:"unknown",earned:false},{id:2,grade:"gold",earned:true}]};
  const first=await merge(s,t,next);
  assert.deepEqual(await merge(s,t,next),first);
  const row=await read(s);
  assert.equal(row.playtimeSec,36300);
  assert.equal(row.trophies.earned,2);
  assert.equal(row.trophies.list[0].earnedAt,iso(-30000));
  assert.equal(row.trophies.list[0].name,"Original");
  assert.equal(row.trophies.list[0].grade,"silver");
  assert.equal(row.lastPlayed,iso(-30000));
  assert.equal(row.icon,"e".repeat(64));
  assert.deepEqual(row.dailyPlaytime,[{date:"2026-08-02",seconds:420}]);
  assert.equal(row.sessions[0].durationSec,60);
  const list=await (await handleViewJson(request(A,"view/games"),env,s,now,"view/games.json")).json();
  assert.equal(list.games.find(x=>x.titleId===H).playtimeSec,900);
  assert.equal(list.games.find(x=>x.titleId===G).playtimeSec,36300);
  const archived=await (await handleMemberProfile(request(A,"member/profile"),env,s,now)).json();
  assert.equal(archived.profileName,"Keep me");
  assert.equal(archived.games.length,2);
  assert.doesNotMatch(JSON.stringify({list,row,archived,first}),/clockV1|projected|marks|binding|psd2\./);
  for (const [k,v] of original) assert.equal(s.data.get(k).toString(),v);
  assert.equal(keys(s).filter(k=>k.endsWith(".merged.json")).length,1);
});
test("old RC6 counter, retries, delayed log and advancing native clock cannot double count",async()=>{
  const s=makeFakeStore(), t=await bind(s,A);
  await saveProfile(s,A,profile([game(36000)]),now);
  for (const [c,v,estimate,want] of [
    [600,1000,true,36000],[900,1300,true,36300],[900,36300,true,36300],[600,1000,true,36300],
    [900,36300,false,36300],[910,36300,false,36300],[920,36320,false,36320],
    [1220,36620,true,36620],[1220,36620,false,36620],[1220,0,false,36620],[1280,36680,true,36680]
  ]) {
    await merge(s,t,payload(c,v,estimate));
    assert.equal((await read(s)).playtimeSec,want);
  }
});
test("two identical libraries stay separate, switched binding has its own baseline, stale credentials cannot post",async()=>{
  const s=makeFakeStore(), ta=await bind(s,A), tb=await bind(s,B);
  await Promise.all([merge(s,ta,payload(40,900)),merge(s,tb,payload(10,120))]);
  await merge(s,tb,payload(30,140));
  await merge(s,ta,payload(90,950));
  assert.equal((await read(s,A)).playtimeSec,950);
  assert.equal((await read(s,B)).playtimeSec,140);
  assert.equal((await send(s,tb,{...payload(999),accountId:A.id})).status,400);
  await unlinkDevice(s,A.id,now);
  assert.equal((await send(s,ta,payload(9999))).status,401);
  const replacement=await bind(s,A);
  await merge(s,replacement,payload(500,500));
  await merge(s,replacement,payload(530,530));
  assert.equal((await read(s,A)).playtimeSec,980);
  assert.equal((await read(s,B)).playtimeSec,140);
});
test("lost acknowledgement after a durable write, racing uploads and a stale retry do not multiply seconds",async()=>{
  const s=makeFakeStore(), t=await bind(s,A);
  await merge(s,t,payload(0,900));
  const put=s.set;
  s.set=async(k,...args)=>{await put(k,...args);if(k.endsWith(".merged.json"))throw Error("lost response");};
  await assert.rejects(merge(s,t,payload(90)),/lost response/);
  s.set=put;
  await merge(s,t,payload(90));
  assert.equal((await read(s)).playtimeSec,990);
  const competing=await Promise.all([send(s,t,payload(150)),send(s,t,payload(180))]);
  assert.ok(competing.every(r=>[200,409].includes(r.status)));
  await merge(s,t,payload(180));
  await merge(s,t,payload(90));
  assert.equal((await read(s)).playtimeSec,1080);
  assert.ok(![...s.data.keys()].some(k=>k.includes("/merge-writers/")));
});
test("no anonymous or malformed or empty sync, no replacement when merged archive exceeds size limits",async()=>{
  const s=makeFakeStore(), t=await bind(s,A);
  assert.equal((await handleDeviceMerge(new Request(base+"device/merge"),env,s,now)).status,405);
  assert.equal((await send(s,"bad",payload(12))).status,401);
  for(const d of [{...payload(2),games:[],clockV1:{}},payload(-1),payload(0.2),{...payload(1),clockV1:{[H]:1}},
    {...payload(1),games:[game(),game()]},{...payload(1),owner:A.id}])assert.equal((await send(s,t,d)).status,400);
  assert.equal(await latestProfile(s,A),null);
  await saveProfile(s,A,profile(Array.from({length:500},(_,i)=>game(645,"PPSA"+(10000+i)))),now);
  assert.equal((await send(s,t,payload(99))).status,413);
  assert.equal((await latestProfile(s,A)).games.length,500);
  assert.equal(keys(s).length,1);
});
test("unpairing during upload and unavailable storage fail before committing a changed archive",async()=>{
  const s=makeFakeStore(), t=await bind(s,A);
  await merge(s,t,payload(0,3600));
  const list=s.list;
  s.list=async opts=>{
    if (opts.prefix.endsWith("/merge-writers/")) await unlinkDevice(s,A.id,now);
    return list(opts);
  };
  assert.equal((await send(s,t,payload(600))).status,401);
  s.list=list;
  const t2=await bind(s,A);
  s.list=async opts=>opts.prefix.endsWith("/profiles/") ? {} : list(opts);
  await assert.rejects(merge(s,t2,payload(9900)),/listing failed/);
  s.list=list;
  assert.equal((await read(s)).playtimeSec,3600);
});
test("a lower old partial, downgrade to legacy full sync or legacy time-only sync cannot wipe RC7 history",async()=>{
  const s=makeFakeStore(), t=await bind(s,A);
  await saveProfile(s,A,profile([game(36000),game(616,H)]),now);
  await savePartial(s,A,{schema:"ps5stats.playtime/1",games:[game(0)],capturedAt:iso(-1000)},now);
  await merge(s,t,payload(0,null,false));
  assert.equal((await read(s)).playtimeSec,36000);
  await merge(s,t,payload(300));
  for (const data of [{...profile([game(0)]),capturedAt:iso(1500)},
      {schema:"ps5stats.playtime/1",games:[game(90)],capturedAt:iso(2500)}]) {
    const r=await handleDeviceSync(new Request(base+"device/sync",{method:"POST",headers:{
      authorization:"Bearer "+t,"content-type":"application/json"},body:JSON.stringify(data)}),env,s,now+2600);
    assert.equal(r.status,200);
    assert.equal((await read(s)).playtimeSec,36300);
    assert.equal((await latestProfile(s,A)).games.find(g=>g.titleId===H).playtimeSec,616);
  }
  await merge(s,t,payload(300));
  await merge(s,t,payload(600));
  assert.equal((await read(s)).playtimeSec,36600);
});

test("missing legacy head aborts the merge without hiding the original, partial-only history is carried forward",async()=>{
  const s=makeFakeStore(), t=await bind(s,A);
  await savePartial(s,A,{schema:"ps5stats.playtime/1",games:[game(2500)],capturedAt:iso(-1000)},now);
  const get=s.get;
  s.get=async (k,opts)=>k.includes("/partial/") ? null : get(k,opts);
  await assert.rejects(merge(s,t,payload(0,null,false)),/missing archive/);
  assert.equal(keys(s).length,1);
  s.get=get;
  await merge(s,t,payload(0,0,false));
  await merge(s,t,payload(60));
  assert.equal((await read(s)).playtimeSec,2560);
});
