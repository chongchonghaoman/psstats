import test from "node:test";
import assert from "node:assert/strict";
import {handlePairing} from "../lib/deviceHandlers.js";
import {handleDeviceSync,handleMemberProfile,handleDeviceDiagnostics} from "../lib/profileHandlers.js";
import {handleViewJson,handleViewGame} from "../lib/viewHandlers.js";
import {createSessionToken} from "../lib/viewAuth.js";
import {makeFakeStore,FIXED_NOW_MS as now} from "./helpers.mjs";

const env = {PS5_SESSION_SECRET:"test-only-diagnostic-isolation-synthetic-secret"};
const account = n => ({kind:"member",id:String(n).repeat(32),loginId:String(n).repeat(16),username:"Player"+n});
const alice=account(1), bob=account(2), time=new Date(now).toISOString();
function request(body, actor, extra={}) {
  const headers = new Headers({"Content-Type":"application/json",...extra});
  if (typeof actor==="string") headers.set("authorization","Bearer "+actor);
  else if (actor) headers.set("cookie","ps5s="+createSessionToken(env.PS5_SESSION_SECRET,now,actor));
  return new Request("https://ps.metrolabs.mobi/api/test",{method:body===undefined?"GET":"POST",headers,
    body:body===undefined?undefined:JSON.stringify(body)});
}
async function pair(s,member) {
  const op=async (type,body,actor)=> (await handlePairing(type,request(body,actor),env,s,now)).json();
  const start=await op("start",{});
  assert.ok((await op("approve",{userCode:start.userCode},member)).ok);
  return (await op("poll",{deviceCode:start.deviceCode})).token;
}
const summary={schema:"psstats.diagnostics/1",version:"0.3.1-rc3",fw:"0x04030000",scan:"missing_playtime",
  library:4,activity:"ok",activity_games:1,activity_sessions:2,unknown_times:1,zero_times:1,native_column:true,
  glt_positive:2,concept_matched:3,concept_positive:1,access_dates:1};
const sample=()=>({schema:"ps5stats.profile/1",profileName:"Private Nick",capturedAt:time,
  diagnostics:{...summary,date_sources:"AC-P"},games:[616,0,null,830].map((playtimeSec,i)=>({
    titleId:"PPSA1000"+i,name:"Name "+i,platform:"ps5",playtimeSec,...(i===0?{playtimeEstimated:true}:{})
  }))});
const key=(user,which)=>"members/"+user.id+"/diagnostics/"+which+".json";
const read=(s,which,user=alice)=>s.get(key(user,which),{type:"json"});
test("a full device sync distinguishes activity, zero, unreadable and native times without exporting diagnostics",async()=>{
  const s=makeFakeStore(), token=await pair(s,alice);
  const profile=sample();
  const response=await handleDeviceSync(request(profile,token),env,s,now);
  assert.equal(response.status,200);
  const report=await read(s,"synced");
  assert.ok(report,"no diagnostic record for the synced device profile");
  assert.deepEqual(report.sources,{PPSA10000:"activity",PPSA10001:"zero",PPSA10002:"unknown",PPSA10003:"native"});
  assert.equal(report.capturedAt,time);
  assert.equal(report.receivedAt,time);
  assert.equal(report.captureTimeAdjusted,false);
  assert.deepEqual(report.dateSources,{PPSA10000:"lastAccessTime",PPSA10001:"lastPlayedDateOnConsole",
    PPSA10002:"none",PPSA10003:"lastPlayedDate"});
  assert.equal(report.activity_sessions,2);
  assert.equal(report.glt_positive,2);
  assert.equal(report.concept_positive,1);
  assert.equal(await read(s,"synced",bob),null);
  assert.doesNotMatch(JSON.stringify(report),/Private Nick|Name 0|psd2|username|owner|user_id|ipAddress/);
  for (const res of [response,await handleMemberProfile(request(undefined,alice),env,s,now),
    await handleViewJson(request(undefined,alice),env,s,now,"view/overview.json"),
    await handleViewGame(request(undefined,alice),env,s,now,"PPSA10000")]) {
    assert.equal(res.status,200);
    assert.doesNotMatch(await res.text(),/diagnostics|activity_sessions|playtimeEstimated|0x04030000|native_column|date_sources|lastAccessTime|dateSources/);
  }
  assert.equal((await handleMemberProfile(request(profile,bob),env,s,now)).status,200);
  assert.equal(await read(s,"synced",bob),null);
  assert.equal((await handleViewJson(request(undefined,bob),env,s,now,key(alice,"synced"))).status,404);
  assert.equal((await handleViewJson(request(undefined,alice),env,s,now,key(alice,"synced"))).status,404);
});

test("paused uploads are authenticated, write-only, bounded and never overwrite a library or a synced report",async()=>{
  const s=makeFakeStore(), token=await pair(s,alice), other=await pair(s,bob);
  const send=(data,actor=token,stamp=now,headers)=>handleDeviceDiagnostics(request(data,actor,headers),env,s,stamp);
  assert.equal((await send(undefined)).status,405);
  assert.equal((await send(summary,null)).status,401);
  assert.equal((await send(summary,alice)).status,401);
  assert.equal((await send(summary,token,now,{"content-type":"text/plain"})).status,415);
  assert.equal((await send({extra:"x".repeat(1024)})).status,413);
  for (const bad of [{account:bob.id},{games:[]},{date_sources:"AC-P"},{activity:"other"},{version:"private value"},{ip:"192.0.2.1"},
    {activity_sessions:1.5},{unknown_times:-1},{activity_games:500},{activity_sessions:30001},{library:501},
    {glt_positive:-2},{concept_positive:4},{concept_matched:-1},{access_dates:5}]) {
    assert.equal((await send({...summary,...bad})).status,400);
  }
  assert.equal(await read(s,"held"),null);
  assert.equal((await handleDeviceSync(request(sample(),token),env,s,now)).status,200);
  const saved=await read(s,"synced");
  const backup=()=>handleMemberProfile(request(undefined,alice),env,s,now).then(res=>res.text());
  const before=await backup();
  const empty={...summary,scan:"no_user_table",library:0,native_column:false,activity:"not_needed",
    activity_games:0,activity_sessions:0,unknown_times:0,zero_times:0,
    glt_positive:-1,concept_matched:-1,concept_positive:-1,access_dates:0};
  assert.equal((await send(empty,other)).status,200);
  assert.equal((await handleMemberProfile(request(undefined,bob),env,s,now)).status,404);
  assert.equal(await read(s,"held"),null);
  assert.equal((await send(summary)).status,200);
  assert.deepEqual(await read(s,"held"),{...summary,receivedAt:time});
  assert.equal((await send(empty,token,now+1000)).status,200);
  assert.equal((await send(summary)).status,200);
  assert.equal((await read(s,"held")).library,0);
  assert.deepEqual(await read(s,"synced"),saved);
  assert.equal(await backup(),before);
  assert.equal([...s.data.keys()].filter(k=>k.includes("/diagnostics/")).length,3);
  await handlePairing("unlink",request({},alice),env,s,now);
  assert.equal((await send(summary)).status,401);
});

test("RC2 markers survive privately, unmarked clients and bad or failed diagnostics cannot break synchronization",async()=>{
  const s=makeFakeStore(),token=await pair(s,alice);
  const upload=body=>handleDeviceSync(request(body,token),env,s,now);
  const profile=sample();
  delete profile.diagnostics;
  assert.equal((await upload(profile)).status,200);
  const legacy=await read(s,"synced");
  assert.equal(legacy.sources.PPSA10000,"activity");
  assert.equal(legacy.sources.PPSA10003,"reported");
  assert.equal(legacy.fw,undefined);
  const bad=sample();
  bad.diagnostics.raw="not allowed";
  assert.equal((await upload(bad)).status,200);
  assert.deepEqual(await read(s,"synced"),legacy);
  assert.equal((await upload({...bad,diagnostics:{...summary,date_sources:"PPPZ"}})).status,200);
  assert.deepEqual(await read(s,"synced"),legacy);
  assert.equal((await upload({...bad,diagnostics:{...summary,library:7}})).status,200);
  assert.deepEqual(await read(s,"synced"),legacy);
  assert.equal((await upload({...bad,games:[]})).status,400);
  const set=s.set;
  s.set=async (k,v)=>{ if(k.includes("/diagnostics/")) throw new Error("unavailable"); return set(k,v); };
  assert.equal((await upload(sample())).status,200);
  assert.deepEqual(await read(s,"synced"),legacy);
  assert.equal((await handleMemberProfile(request(undefined,alice),env,s,now)).status,200);
});

test("diagnostics distinguish an adjusted capture timestamp from the actual source of a game's date",async()=>{
  const s=makeFakeStore(),token=await pair(s,alice),data=sample();
  data.capturedAt="2020-07-01T12:00:00.000Z";
  data.games[0].lastPlayed="2026-10-02T01:55:04.307Z";
  assert.equal((await handleDeviceSync(request(data,token),env,s,now)).status,200);
  const report=await read(s,"synced");
  assert.equal(report.captureTimeAdjusted,true);
  assert.equal(report.dateSources.PPSA10000,"lastAccessTime");
  assert.equal(report.capturedAt,time);
});

const fieldReport = () => ({
  schema:"psstats.time-fields/1",version:"0.3.1-rc4",fw:"0x04030000",library:4,
  libraryHash:"f".repeat(64),limited:false,app:"ok",activity:"ok",log:"ok",pe:"no_user_fields",
  columns:[
    {table:"iconinfo",scope:"member",name:"accumulatedPlayDurationMs",type:"integer",duplicates:0,
      values:["62135596800000777","0",null,"?"]},
    {table:"concepticoninfo",scope:"member",name:"totalPlayedTime",type:"integer",duplicates:1,
      values:[["12","34"],"-","0",null]},
    {table:"history",scope:"uid",name:"lastPlayedDate",type:"text",duplicates:0,
      values:["2026-07-15T12:00:00.000Z","-",null,null]},
    {table:"contentinfo",scope:"schema",name:"playSeconds",type:"real"},
    {table:"log",scope:"events",name:"fgTime",type:"array",values:[1,0,0,0]},
    {table:"derived",scope:"derived",name:"sessionSeconds",type:"integer",values:[616,null,null,null]}
  ]
});

test("field reports are write-only, per binding, and preserve the two last distinct observations",async()=>{
  const s=makeFakeStore(), a=await pair(s,alice), b=await pair(s,bob);
  const send=(report,token=a,t=now)=>handleDeviceDiagnostics(request(report,token),env,s,t);
  const one=fieldReport(), two=fieldReport(), three=fieldReport();
  two.columns[0].values[0]="62135596800300777";
  three.columns[0].values[0]="62135596800600777";
  assert.equal((await send(one,null)).status,401);
  assert.equal((await send(one,alice)).status,401);
  assert.deepEqual(await (await send(one)).json(),{ok:true});
  assert.equal((await handleMemberProfile(request(undefined,alice),env,s,now)).status,404);
  assert.equal(await read(s,"time-fields",bob),null);
  assert.equal((await send(two,a,now+1000)).status,200);
  await send(two,a,now+2000);
  await send(three,a,now);
  const record=await read(s,"time-fields");
  assert.deepEqual(record.current,{...two,receivedAt:new Date(now+1000).toISOString()});
  assert.deepEqual(record.previous,{...one,receivedAt:time});
  await send(three,a,now+3000);
  assert.deepEqual((await read(s,"time-fields")).previous,record.current);
  assert.equal((await send({...one,library:0,columns:[],app:"no_table"},b)).status,200);
  assert.equal((await read(s,"time-fields",bob)).current.library,0);
  assert.equal((await read(s,"time-fields")).current.library,4);
  assert.equal((await handleDeviceSync(request(sample(),a),env,s,now)).status,200);
  for (const result of [await handleMemberProfile(request(undefined,alice),env,s,now),
      await handleViewJson(request(undefined,alice),env,s,now,"view/overview.json"),
      await handleViewGame(request(undefined,alice),env,s,now,"PPSA10000")]) {
    assert.equal(result.status,200);
    assert.doesNotMatch(await result.text(),/libraryHash|time-fields|accumulatedPlayDurationMs|621355968/);
  }
  for (const user of [alice,bob]) {
    assert.equal((await handleViewJson(request(undefined,user),env,s,now,key(alice,"time-fields"))).status,404);
  }
  await handlePairing("unlink",request({},alice),env,s,now);
  assert.equal((await send(one)).status,401);
});

test("time field input rejects raw logs, identifiers, unsupported types, malformed and oversized arrays",async()=>{
  const s=makeFakeStore(),a=await pair(s,alice);
  const report=fieldReport(), col=report.columns[0];
  const send=data=>handleDeviceDiagnostics(request({...report,...data},a),env,s,now);
  for (const bad of [{account:bob.id},{libraryHash:"private"},{fw:"0x11600005"},{library:501},
    {rawLog:"event"},{library:0},{columns:Array(97).fill(col)},{columns:[null]},{columns:123}]) {
    assert.equal((await send(bad)).status,400);
  }
  for (const bad of [{name:"sessionToken"},{name:"userId"},{name:"lastPlayedUsername"},
    {name:"unrelated"},{table:"iconinfo_0000000012"},{table:"/home"},{values:[0,1,2,3]},
    {values:["private",null,null,null]},{values:[[1,2],"-","-","-"]},{values:[null]},
    {values:[["1","2","3","4","5"],null,null,null]},{scope:"schema"},{scope:"events"},
    {duplicates:-1},{name:"sessionId"},{profileName:"x"},{values:["https://example.com","0","0","0"]}]) {
    assert.equal((await send({columns:[{...col,...bad}]})).status,400);
  }
  assert.equal((await send({data:"x".repeat(192*1024)})).status,413);
  assert.equal(await read(s,"time-fields"),null);
  assert.equal((await send({library:500,columns:[{...col,values:Array(500).fill("0")}]})).status,200);
});
