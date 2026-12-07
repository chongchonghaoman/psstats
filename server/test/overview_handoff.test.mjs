import assert from "node:assert/strict";
import test from "node:test";
import {handleOverview} from "../cloud-functions/api/view/overview.js";
import {saveProfile} from "../lib/memberStore.js";
import {createSessionToken} from "../lib/viewAuth.js";
import {FIXED_NOW_MS as now, makeFakeStore, TEST_TOKEN} from "./helpers.mjs";

test("the full-library handoff requires the same verified member and revision, and refresh reads the latest sync", async () => {
  const store = makeFakeStore();
  const env = {PS5_SESSION_SECRET:TEST_TOKEN};
  const player = digit => ({kind:"member", id:digit.repeat(32), loginId:digit.repeat(16), username:"Player " + digit});
  const a = player("1"), b = player("2");
  const get = (account, query, time = now) => handleOverview(new Request("https://example.test/api/view/overview" + query,
    {headers:account ? {Cookie:"ps5s=" + createSessionToken(TEST_TOKEN,now,account)} : {}}), env, store, time);
  const games = Array.from({length:10}, (_,i) => ({titleId:"PPSA0000" + i, name:"Game " + i, playtimeSec:i + 1}));
  await saveProfile(store,a,{capturedAt:new Date(now-1000).toISOString(),games},now);
  const home = await (await get(a,"?home=1")).json();
  assert.equal(home.complete,false);
  assert.ok(home.games.length <= 6);
  const query = "?handoff=" + home.revision;
  const fill = await get(a,query);
  assert.match(fill.headers.get("Server-Timing"),/handoff/);
  assert.equal((await fill.json()).games.length,10);
  assert.equal((await get(null,query)).status,401);
  assert.equal((await (await get(b,query)).json()).games.length,0);
  await saveProfile(store,a,{capturedAt:new Date(now).toISOString(),games:games.slice(0,1)},now);
  assert.equal((await (await get(a,"")).json()).games.length,1);
  assert.equal((await (await get(a,query,now+31_000)).json()).games.length,1);
});
