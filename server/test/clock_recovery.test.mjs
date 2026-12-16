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


const stream="1".repeat(64);
function rc8(carry,live=carry,total=live,opts={}) {
  const d=payload(live,total,true);
  return {...d,clockV2:{stream,established:true,history:carry ? {[G]:carry}:{},...opts}};
}
const choose=(d,review,seconds=review.seconds)=>({...d,decision:{ticket:review.ticket,seconds}});
async function fixture(verified=true) {
  const s=makeFakeStore(), t=await bind(s,A);
  await saveProfile(s,A,profile([game(36000),game(616,H)]),now);
  const original=keys(s)[0], backup=s.data.get(original).toString();
  if (verified) {
    const get=s.getMetadata;
    s.getMetadata=async(k,...opts)=>k===original ? {headers:{"last-modified":"Tue, 01 Dec 2026 08:30:00 GMT"}} : get(k,...opts);
  }
  return {s,t,unchanged:()=>assert.equal(s.data.get(original).toString(),backup)};
}
const expectHours=async(s,hours,a=A)=>assert.equal((await read(s,a)).playtimeSec,hours*3600);
test("RC6 unsynced 2 h + older cloud 10 h is 12 h, never 14 h, and a repeated snapshot stays at 12 h",async()=>{
  const {s,t,unchanged}=await fixture();
  for (const d of [rc8(7200),rc8(7200),rc8(7200,7200,43200)]){
    assert.equal((await merge(s,t,d)).review,undefined);await expectHours(s,12);
  }
  await merge(s,t,rc8(7200,10800));await expectHours(s,13);
  await merge(s,t,payload(10800,46800,false));await expectHours(s,13);
  await merge(s,t,rc8(7200,10800));await expectHours(s,13);
  const exported=await (await handleMemberProfile(request(A,"member/profile"),env,s,now)).json();
  assert.doesNotMatch(JSON.stringify(exported),/recovery|stream|clockV2|legacy|ticket|marks|decisions/);
  assert.equal(exported.games.find(g=>g.titleId===H).playtimeSec,616); unchanged();
});
test("RC7 had already credited an hour, then RC8 only fills the 2 h hole; retry after re-pair preserves account and watermark",async()=>{
  const {s,t,unchanged}=await fixture();
  await merge(s,t,payload(7200));await expectHours(s,10);
  await merge(s,t,payload(10800));await expectHours(s,11);
  const upgraded=rc8(10800);
  await merge(s,t,upgraded);await expectHours(s,13);
  await merge(s,t,upgraded);await expectHours(s,13);
  await unlinkDevice(s,A.id,now);
  const next=await bind(s,A);
  assert.equal((await send(s,t,rc8(10800,14400))).status,401);
  await merge(s,next,rc8(10800,14400));await expectHours(s,14);
  await merge(s,next,rc8(10800,14400));await expectHours(s,14);
  await merge(s,next,rc8(14400,14400,14400,{stream:"b".repeat(64)}));await expectHours(s,14);unchanged();
});
test("RC7 with no hole, a complete 12 h local total, and a native shadow never receive a second credit",async()=>{
  for (const path of ["rc7","full","native"]) {
    const {s,t}=await fixture();
    if(path==="rc7"){
      await merge(s,t,payload(0,0,false));
      await merge(s,t,payload(7200));
    }
    const d=rc8(7200,7200,path==="rc7" ? 7200 : 43200);
    if(path==="native")d.games[0].playtimeEstimated=false;
    assert.equal((await merge(s,t,d)).review,undefined);
    await expectHours(s,12);
    await merge(s,t,rc8(7200));await expectHours(s,12);
  }
});
test("pre-upgrade diagnostic receipt can establish provenance without trusting an imported date",async()=>{
  const {s,t}=await fixture(false);
  await s.set("members/"+A.id+"/diagnostics/synced.json",JSON.stringify({
    receivedAt:iso(-4000), capturedAt:iso(-5000), sources:{[G]:"native"}}));
  assert.equal((await merge(s,t,rc8(7200))).review,undefined);
  await expectHours(s,12);
});
test("ambiguous archives require explicit choice, unaffected future increments continue, partial, decline and replay are idempotent",async()=>{
  for(const amount of [0,3600,7200]){
    const {s,t}=await fixture(false);
    const {review}=await merge(s,t,rc8(7200));
    assert.equal(review.seconds,7200);await expectHours(s,10);
    const d=rc8(7200,10800);
    assert.deepEqual((await merge(s,t,d)).review,review);
    await expectHours(s,11);
    assert.ok((await merge(s,t,choose(d,review,9000))).review);
    await expectHours(s,11);
    assert.equal((await merge(s,t,choose(d,review,amount))).review,undefined);
    await merge(s,t,choose(d,review,amount));
    await expectHours(s,11+amount/3600);
    await merge(s,t,rc8(7200,14400));await expectHours(s,12+amount/3600);
  }
});
test("pending credit gets smaller on late catch-up, stale decisions, changed account, forged private data cannot spend it",async()=>{
  const {s,t}=await fixture(false), tb=await bind(s,B);
  await saveProfile(s,B,profile([game(18000)]),now);
  const d=rc8(7200);
  const {review}=await merge(s,t,d);
  const b=await merge(s,tb,choose(d,review));
  assert.ok(b.review && b.review.ticket!==review.ticket);await expectHours(s,5,B);
  const late=rc8(7200,7200,39600);
  const left=await merge(s,t,choose(late,review));
  assert.equal(left.review.seconds,3600);assert.notEqual(left.review.ticket,review.ticket);
  await expectHours(s,11);
  const recovered=rc8(7200,7200,43200);recovered.games[0].playtimeEstimated=false;
  assert.equal((await merge(s,t,choose(recovered,left.review))).review,undefined);
  await expectHours(s,12);await expectHours(s,5,B);
  for(const bad of [rc8(7200,2),rc8(7200,7200,7200,{stream:"oops"}),rc8(7200,7200,7200,{uid:4}),
      {...d,account:B.id},{...d,decision:{ticket:review.ticket,seconds:-1}},choose(payload(7200),review)])
    assert.equal((await send(s,t,bad)).status,400);
});
test("crash after commit and racing confirmations never spend the same migration twice",async()=>{
  const {s,t}=await fixture(false);
  const d=rc8(7200),{review}=await merge(s,t,d),accepted=choose(d,review);
  const put=s.set;
  s.set=async(k,...args)=>{await put(k,...args);if(k.endsWith(".merged.json"))throw Error("lost response");};
  await assert.rejects(merge(s,t,accepted),/lost response/);s.set=put;
  await Promise.all([send(s,t,accepted),send(s,t,accepted)]);
  await merge(s,t,accepted);await expectHours(s,12);
});
test("offline before first upload, unknown preregistration history and no user-provided account selection",async()=>{
  const {s,t}=await fixture();
  const d=rc8(7200,10800,10800,{established:false});
  const {review}=await merge(s,t,d);
  assert.equal(review.seconds,7200);await expectHours(s,11);
  await merge(s,t,choose(d,review));await expectHours(s,13);
  const b=await bind(s,B);
  await merge(s,b,rc8(0,60));assert.equal((await read(s,B)).playtimeSec,60);
  await expectHours(s,13);
});
test("reimporting a phone backup never resets the private counter or reopens a spent migration",async()=>{
  for(const legacy of [0,7200]) {
    const {s,t}=await fixture();
    await merge(s,t,rc8(legacy,7200));await expectHours(s,12);
    const clean=await latestProfile(s,A);
    assert.equal((await saveProfile(s,A,{...clean,capturedAt:iso(1000)},now+1000)).status,200);
    const again=await merge(s,t,rc8(legacy,7200));
    assert.equal(again.review,undefined);await expectHours(s,12);
    await merge(s,t,rc8(legacy,10800));await expectHours(s,13);
  }
});
test("each title settles separately and old or foreign tickets never confirm other games",async()=>{
  const {s,t}=await fixture(false);
  const d=rc8(7200);
  d.games.push({...game(600,H),playtimeEstimated:true});
  d.clockV1[H]=600;d.clockV2.history[H]=600;
  const {review:first}=await merge(s,t,d);
  assert.equal(first.titleId,G);
  const {review:second}=await merge(s,t,choose(d,first));
  assert.equal(second.titleId,H);assert.equal(second.seconds,600);
  assert.deepEqual((await merge(s,t,choose(d,first))).review,second);
  assert.equal((await merge(s,t,choose(d,second))).review,undefined);
  await expectHours(s,12);
  assert.equal((await latestProfile(s,A)).games.find(g=>g.titleId===H).playtimeSec,1216);
});
