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
test("sessions aggregate 24h weekday/weekend hours in Asia/Shanghai, session buckets, streaks and day top game",()=>{
  const g1={titleId:"PPSA11111",npwr:"NPWR00001_00",name:"第一款",platform:"ps5",playtimeSec:14400,trophies:{total:5,earned:3,platinum:1}};
  const g2={titleId:"CUSA22222",npwr:"NPWR00002_00",name:"PS4 作品",platform:"ps4",playtimeSec:3600,trophies:{total:2,earned:1,platinum:0}};
  // 2026-08-14 Fri 13:00Z = Fri 21:00+08 (1.5h), 2026-08-15 Sat 12:30Z = Sat 20:30+08 (2.5h), 2026-08-16 Sun 06:00Z = Sun 14:00+08 (0.5h)
  const detail={
    PPSA11111:{
      dailyPlaytime:[
        {date:"2026-08-14",seconds:5400},
        {date:"2026-08-15",seconds:9000},
        {date:"2026-08-16",seconds:1800}
      ],
      sessions:[
        {start:"2026-08-14T13:00:00.000Z",end:"2026-08-14T14:30:00.000Z",durationSec:5400},
        {start:"2026-08-15T12:30:00.000Z",end:"2026-08-15T15:00:00.000Z",durationSec:9000}
      ],
      trophies:{list:[{id:0,grade:"platinum",name:"白金",earned:true,earnedAt:"2026-08-15T14:00:00.000Z"}]}
    },
    CUSA22222:{
      dailyPlaytime:[{date:"2026-08-16",seconds:1800}],
      sessions:[{start:"2026-08-16T06:00:00.000Z",end:"2026-08-16T06:30:00.000Z",durationSec:1800}],
      trophies:{list:[]}
    }
  };
  const a=buildActivity({games:[g1,g2]},detail);
  assert.equal(a.summary.longestStreak,3);
  assert.equal(a.summary.activeDays,3);
  assert.equal(a.summary.recordedSeconds,18000);
  assert.equal(a.summary.platinumTrophies,1);
  assert.equal(a.summary.peakMonth.month,"2026-08");
  assert.equal(a.daily[1].topTitleId,"PPSA11111");
  assert.equal(a.daily[1].trophies,1);
  assert.equal(a.rhythm.sessionCount,3);
  assert.deepEqual(a.rhythm.buckets,{short:1,medium:1,long:1});
  assert.equal(a.rhythm.weekdayHours[21],3600);
  assert.equal(a.rhythm.weekdayHours[22],1800);
  assert.equal(a.rhythm.weekendHours[20],1800);
  assert.equal(a.rhythm.weekendHours[21],3600);
  assert.equal(a.rhythm.weekendHours[22],3600);
  assert.equal(a.rhythm.weekendHours[14],1800);
  assert.equal(a.rhythm.peakWindow.bestWeekday,6);
  assert.equal(a.months[0].isPeak,true);
  assert.equal(a.months[0].platinums,1);
  assert.equal(a.months[0].gamesCount,2);
  assert.equal(a.months[0].mostPlayed[0].platinums,1);
});
