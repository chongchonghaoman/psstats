import {readFile} from "node:fs/promises";
import {randomBytes} from "node:crypto";
import {pathToFileURL} from "node:url";
import {resolve} from "node:path";
import assert from "node:assert/strict";
if (process.argv.length < 4) {
  if (process.env.NODE_TEST_CONTEXT) process.exit(0);
  console.error('usage: node server/test/offline_clock_replay.mjs REPO CAPTURE.json [--check-gaps]');
  process.exit(2);
}
const repo = pathToFileURL(resolve(process.argv[2])+'/');
const load = path=>import(new URL('server/'+path,repo));
const {makeFakeStore}=await load('test/helpers.mjs');
const {createPairing,approvePairing,pollPairing}=await load('lib/devicePairing.js');
const {handleDeviceMerge}=await load('lib/deviceMerge.js');
const {latestProfile}=await load('lib/memberStore.js');
const {diagnosticKey}=await load('lib/deviceDiagnostics.js');
const {createSessionToken}=await load('lib/viewAuth.js');
const {handleViewGame}=await load('lib/viewHandlers.js');
const {buildActivity}=await load('lib/activity.js');
globalThis.fetch=()=>{throw Error('all replay is local')};
const capture = resolve(process.argv[3]);
const cases=JSON.parse(await readFile(capture,'utf8'));
const account={kind:'member',id:'d'.repeat(32),loginId:'A'.repeat(16),username:'Offline case'};
const env={PS5_SESSION_SECRET:randomBytes(32).toString('hex')};
const results={};
for(const [name,frames] of Object.entries(cases)){
  const title=name.endsWith('rotated')?'CUSA50002':'PPSA50001';
  const s=makeFakeStore();
  let now=Date.parse(frames[0].capturedAt)+500;
  const start=await createPairing(s,env,now);
  assert((await approvePairing(s,env,start.userCode,account,now)).ok);
  const {token}=await pollPairing(s,env,start.deviceCode,now);
  const seq=[];
  for(const {_timerHeader,...payload} of [...frames,frames.at(-1)]){
    now+=1000;
    assert.match(_timerHeader,/^1,[0-6],/);
    const req=new Request('https://local.invalid/api/device/merge',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json','x-psstats-timer':_timerHeader},body:JSON.stringify(payload)});
    const r=await handleDeviceMerge(req,env,s,now);
    assert.equal(r.status,200,await r.text());
    const data=(await latestProfile(s,account)).games.find(g=>g.titleId===title);
    const diag=await s.get(diagnosticKey(account,'synced'),{type:'json'});
    const phone=await handleViewGame(new Request('https://local.invalid/api/view/game/'+title,
      {headers:{cookie:'ps5s='+createSessionToken(env.PS5_SESSION_SECRET,now,account)}}),env,s,now);
    assert.equal(phone.status,200);
    const detail=await phone.json();
    assert(!Object.hasOwn(detail,'timer'));
    assert.equal(data.playtimeSec,detail.playtimeSec);
    const activity=buildActivity({games:[data]},{[title]:detail},{now});
    seq.push({foreground:payload.clockV1[title],sent:payload.games.find(g=>g.titleId===title).playtimeSec,phone:detail.playtimeSec,source:diag.sources[title],days:activity.summary.activeDays,sessions:activity.rhythm.sessionCount,calendar:activity.summary.recordedSeconds});
  }
  assert.deepEqual(seq.at(-1),seq.at(-2),'same payload should be idempotent');
  seq.pop();
  results[name]=seq;
  console.log(name,'FOREGROUND',seq.map(x=>x.foreground),'UPLOADED',seq.map(x=>x.sent),'PHONE',seq.map(x=>x.phone),'SOURCE',seq.map(x=>x.source),'active days, sessions, daily seconds',seq.at(-1).days,seq.at(-1).sessions,seq.at(-1).calendar);
}
for(const fw of ['0x04030000','0x10010000']){
  assert.equal(results[fw+'-early'].at(-1).phone,619);
  assert.equal(results[fw+'-late'].at(-1).foreground,19);
  assert.equal(results[fw+'-late'].at(-1).phone,619);
  assert.equal(results[fw+'-rotated'].at(-1).phone,1800);
  assert.equal(results[fw+'-offline'].at(-1).phone,12);
}
console.log('PASS all scenarios retried without duplicate credit');
if(process.argv.includes('--check-gaps')){
  const missing=[];
  for(const fw of ['0x04030000','0x10010000']){
    for(const [scenario,field,want] of [['rotated','phone',1800],['rotated','calendar',1800],['rotated','sessions',1],['early','calendar',619],['late','phone',619],['late','calendar',619],['early','sessions',2],['late','sessions',2],['offline','phone',12],['offline','calendar',12],['offline','sessions',1]]){
      const got=results[fw+'-'+scenario].at(-1)[field];
      if(got!==want)missing.push([fw,scenario,field,want,got]);
    }
  }
  if(results['slow-native'].at(-1).phone!==7799)missing.push(['0x10010000','slow-native','phone',7799,results['slow-native'].at(-1).phone]);
  assert.deepEqual(results['slow-native'].map(x=>x.phone),[7200,7200,7201,7799,7799]);
  assert.equal(results['slow-native'].at(-1).sessions,1);
  assert.equal(results['slow-native'].at(-1).calendar,599);
  assert.deepEqual(results['slow-native'].map(x=>x.source),['native','native','native','activity','native']);
  console.log('Still open (firmware, scenario, metric, target, current)',missing);
  if(missing.length)process.exitCode=1;
}
