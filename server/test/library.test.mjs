import assert from "node:assert/strict";
import test from "node:test";
import { makeLibrary } from "../library.js";

const trophySet = { supported: true, total: 20, earned: 4, silver: 1, bronze: 3 };
const title = (id, name, extra = {}) => ({ titleId: id, name, platform: "ps5", playtimeSec: 3600, ...extra });

test("screened applications, unresolved launch IDs and unbound trophy IDs never count as played games", () => {
  const rows = ["PPSA09730","PPSA99288","PPSA03977","PPSA99008","PPSA14002","PPSA92000"].map(id=>title(id,id));
  rows.push(title("PPSA90005","ProsperoStore"), title("PPSA90006"," YouTube™ "),
    title("NPWR39404_00","NPWR39404_00",{ trophyOnly:true, trophies:trophySet }));
  rows.push(title("PPSA00001","YouTubers Life 2", { trophies:{ supported:true, earned:0, total:0 } }),
    title("CUSA00002","Detroit: Become Human", { platform:"ps4", trophies:{ supported:false } }));
  const original = structuredClone(rows);
  const lib = makeLibrary(rows);
  assert.deepEqual(new Set(lib.games.map(g=>g.name)),new Set(["YouTubers Life 2","Detroit: Become Human"]));
  assert.equal(lib.playtimeSec,7200);
  assert.equal(lib.byId.size,2);
  assert.equal(lib.trophyGames.length,0);
  assert.equal(lib.totals.total,0);
  assert.deepEqual(rows,original);
});

test("shared packs count once, and a named standalone trophy set stays in trophies until linked", () => {
  const lib = makeLibrary([
    title("NPWR00001_00","First Game",{ trophyOnly:true, npwr:"NPWR00001_00", trophies:trophySet }),
    title("PPSA11111","First Game",{ npwr:"NPWR00001_00", trophies:trophySet }),
    title("CUSA22222","First Game PS4",{ npwr:"NPWR00001_00", trophies:trophySet }),
    title("NPWR00003_00","Another Game",{ trophyOnly:true, npwr:"NPWR00003_00", trophies:trophySet }),
  ]);
  assert.equal(lib.games.length,2);
  assert.equal(lib.playtimeSec,7200);
  assert.deepEqual(lib.trophyGames.map(g=>g.titleId),["PPSA11111","NPWR00003_00"]);
  assert.deepEqual(lib.totals,{earned:8,total:40,platinum:0,gold:0,silver:2,bronze:6});
});

test("confirmed names repair old placeholders, an app category wins over trophy and playtime evidence", () => {
  const lib = makeLibrary([
    title("PPSA14002","PPSA14002",{trophies:{...trophySet,setName:"A Real Game"}}),
    title("PPSA00009","Video Player",{appCategoryType:"Media",trophies:trophySet}),
    title("PPSA00010","007 初露锋芒 2468c.com"),
  ]);
  assert.deepEqual(lib.games.map(g=>g.name),["A Real Game","007 初露锋芒"]);
});

test("optional hiddenIds hides user-excluded titles without dropping shared remaining variants or mutating input", () => {
  const rows = [
    title("PPSA11111", "Main Game", { npwr: "NPWR00001_00", trophies: trophySet }),
    title("CUSA22222", "Main Game PS4", { platform: "ps4", npwr: "NPWR00001_00", trophies: trophySet }),
    title("CUSA99012", "RetroArch", { platform: "ps4", playtimeSec: 7200, trophies: { supported: false } }),
  ];
  const snapshot = structuredClone(rows);
  const lib = makeLibrary(rows, { hiddenIds: ["cusa99012", "CUSA22222"] });
  assert.deepEqual(lib.games.map(g => g.titleId), ["PPSA11111"]);
  assert.equal(lib.playtimeSec, 3600);
  assert.deepEqual(lib.totals, { earned: 4, total: 20, platinum: 0, gold: 0, silver: 1, bronze: 3 });
  assert.equal(lib.byId.has("CUSA99012"), false);
  assert.deepEqual(rows, snapshot);
});
