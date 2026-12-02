import test from "node:test";
import assert from "node:assert/strict";
import {normalizeProfile, projectGame, projectEntry, exportGame} from "../lib/memberProfile.js";
import astro from "../dev/sample-view/game/PPSA01650.json" with {type:"json"};
const wrap = games => ({schema:"ps5stats.profile/1",capturedAt:"2026-12-01T01:30:00Z",profileName:"玩家",games});
test("owner exports preserve aggregate progress for partial award lists and remove personal archive fields",()=>{
  const portable = exportGame(astro), p = normalizeProfile(wrap([portable]));
  assert.deepEqual(p.games[0], portable);
  const e = projectEntry(portable), d = projectGame(portable);
  assert.equal(e.trophies.earned, 13); assert.equal(e.trophies.total,46);
  assert.equal(d.trophies.counts.silver,5); assert.equal(d.trophies.progress,28);
  assert.equal(d.trophies.hasPlatinum,true); assert.equal(d.trophies.list[0].id,0);
  assert.ok(!JSON.stringify(portable).match(/(debugKeys|"uid"|"icon"|"event"|"schema")/));
});
test("apps and bare titles are filtered while identified trophy-only packs retain progress",()=>{
  const game = exportGame(astro), pack={...game,titleId:"NPWR12345_00",npwr:"NPWR12345_00",name:"独立奖杯组"};
  const p = normalizeProfile(wrap([game,pack,{...game,titleId:"PPSA88888",name:"YouTube"},{...game,titleId:"PPSA55555",name:"PPSA55555"}]));
  assert.equal(p.games.length,2);assert.ok(p.games.find(g=>g.trophyOnly));assert.deepEqual(normalizeProfile(p),p);
});
test("invalid schemas, ambiguous awards, timings and excessive histories are rejected",()=>{
  const g=exportGame(astro);
  for(const value of [{...wrap([]),schema:"other"},wrap([g,g]),wrap([{...g,playtimeSec:-1}]),
    wrap([{...g,dailyPlaytime:[{date:"2026-02-30",seconds:22}]}]),
    wrap([{...g,trophies:{supported:true,total:2,list:[{id:0,grade:"gold",earned:"false"}]}}]),
    wrap([{...g,trophies:{supported:true,total:2,list:[g.trophies.list[0],g.trophies.list[0]]}}])]){
    assert.throws(()=>normalizeProfile(value));
  }
});
