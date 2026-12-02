import test from "node:test";
import assert from "node:assert/strict";
import {buildActivity} from "../lib/activity.js";
const game=(titleId,npwr,name)=>({titleId,npwr,name,platform:"ps5",trophies:{total:3,earned:2}});
const games=[game("PPSA11111","NPWR00001_00","第一款"),game("CUSA11111","NPWR00002_00","第二款"),game("PPSA22222","NPWR00001_00","同组版本")];
const award=(id,earnedAt)=>({id,grade:"gold",name:"奖杯"+id,earned:true,earnedAt});
test("Shanghai midnight, per-game hours, zero coverage and shared trophy IDs",()=>{
  const days=seconds=>[{date:"2026-02-01",seconds},{date:"2026-02-02",seconds:0}];
  const detail={
    PPSA11111:{dailyPlaytime:days(1800),trophies:{list:[award(0,null),award(1,null)]}},
    CUSA11111:{dailyPlaytime:days(3600),trophies:{list:[award(0,"2026-01-31T16:30:00Z"),{...award(9,null),earned:false}]}},
    PPSA22222:{trophies:{list:[award(0,"2026-01-31T16:30:00Z")]}}};
  const a=buildActivity({games},detail);
  assert.equal(a.trophies.length,2);assert.equal(a.trophies[0].date,"2026-02-01");assert.equal(a.unknownTrophies.length,1);
  assert.equal(a.months[0].activeDays,1);assert.equal(a.months[0].coverageDays,2);assert.equal(a.months[0].seconds,5400);
  assert.deepEqual(a.months[0].mostPlayed.map(g=>g.seconds),[3600,1800]);assert.equal(a.months[0].complete,false);
});
test("award-only month has unknown playtime and an empty archive has no invented months",()=>{
  const a=buildActivity({games:[games[0]]},{PPSA11111:{trophies:{list:[award(2,"2026-01-01T00:00:00Z")]}}});
  assert.equal(a.months[0].recorded,false);assert.equal(a.range.from,null);
  assert.deepEqual(buildActivity({games:[]}).months,[]);
});
