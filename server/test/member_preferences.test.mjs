import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { handleAuthRegister } from "../cloud-functions/api/auth/register.js";
import { handleMemberFriends } from "../cloud-functions/api/member/friends.js";
import { handleMemberPreferences } from "../cloud-functions/api/member/preferences.js";
import { handleActivity } from "../cloud-functions/api/view/activity.js";
import { handleOverview } from "../cloud-functions/api/view/overview.js";
import { handleFriendView } from "../lib/friendView.js";
import { normalizeProfile } from "../lib/memberProfile.js";
import { createSessionToken } from "../lib/viewAuth.js";
import { handleViewGame, handleViewJson } from "../lib/viewHandlers.js";
import { mergeMemberCovers } from "../lib/memberStore.js";
import { FIXED_NOW_MS, makeFakeStore, makeRequest, putObjectInStore, TEST_TOKEN } from "./helpers.mjs";

const ORIGIN = "https://ps.metrolabs.mobi";
const env = { PS5_SESSION_SECRET: TEST_TOKEN };

async function register(store, username) {
  const res = await handleAuthRegister(makeRequest(ORIGIN + "/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: "correct horse battery staple" }),
  }), env, store, FIXED_NOW_MS, "127.0.0.1");
  assert.equal(res.status, 201);
  return (await res.json()).account;
}

function authed(account, path, { method = "GET", body, headers = {} } = {}) {
  const token = createSessionToken(TEST_TOKEN, FIXED_NOW_MS, account);
  return makeRequest(ORIGIN + path, {
    method,
    headers: {
      cookie: `ps5s=${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

test("member preferences isolate hidden homebrew titles across library, stats, activity and friend view while preserving sync snapshots", async () => {
  const store = makeFakeStore();
  const [owner, friend] = await Promise.all(["Owner", "Friend"].map(name => register(store, name)));
  const sendReq = await (await handleMemberFriends(authed(friend, "/api/member/friends", {
    method: "POST", body: { action: "request", loginId: owner.loginId },
  }), env, store, FIXED_NOW_MS)).json();
  assert.equal((await handleMemberFriends(authed(owner, "/api/member/friends", {
    method: "POST", body: { action: "accept", loginId: friend.loginId, requestId: sendReq.requestId },
  }), env, store, FIXED_NOW_MS)).status, 200);

  const profile = normalizeProfile({
    schema: "ps5stats.profile/1",
    capturedAt: new Date(FIXED_NOW_MS - 1000).toISOString(),
    profileName: "Owner",
    games: [
      {
        titleId: "PPSA21567",
        name: "Black Myth: Wukong",
        platform: "ps5",
        playtimeSec: 7200,
        lastPlayed: "2026-12-01T00:10:00Z",
        dailyPlaytime: [{ date: "2026-12-01", seconds: 7200 }],
        trophies: {
          supported: true,
          earned: 1,
          total: 2,
          counts: { platinum: 0, gold: 1, silver: 0, bronze: 0 },
          list: [
            { id: 0, grade: "gold", earned: true, earnedAt: "2026-12-01T00:05:00Z", name: "First Gold" },
            { id: 1, grade: "silver", earned: false, name: "Locked" },
          ],
        },
      },
      {
        titleId: "CUSA99012",
        name: "RetroArch",
        platform: "ps4",
        playtimeSec: 18000,
        lastPlayed: "2026-12-01T01:00:00Z",
        dailyPlaytime: [{ date: "2026-12-01", seconds: 18000 }],
        trophies: {
          supported: true,
          earned: 2,
          total: 4,
          counts: { platinum: 0, gold: 0, silver: 1, bronze: 1 },
          list: [
            { id: 0, grade: "silver", earned: true, earnedAt: "2026-12-01T00:50:00Z", name: "Boot App" },
            { id: 1, grade: "bronze", earned: true, earnedAt: "2026-12-01T00:55:00Z", name: "Core Loaded" },
          ],
        },
      },
    ],
  });
  const json = JSON.stringify(profile);
  const hashKey = `${String(Date.parse(profile.capturedAt)).padStart(13, "0")}-${createHash("sha256").update(json).digest("hex")}`;
  await store.set(`members/${owner.id}/profiles/${hashKey}.json`, json);
  const coverObj = await putObjectInStore(store, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  await mergeMemberCovers(store, owner, { CUSA99012: coverObj.h });

  // Auth & validation guards
  assert.equal((await handleMemberPreferences(makeRequest(ORIGIN + "/api/member/preferences"), env, store, FIXED_NOW_MS)).status, 401);
  assert.equal((await handleMemberPreferences(authed(owner, "/api/member/preferences", {
    method: "POST", body: { titleId: "../bad", visible: false },
  }), env, store, FIXED_NOW_MS)).status, 400);
  assert.equal((await handleMemberPreferences(authed(owner, "/api/member/preferences", {
    method: "POST", body: { titleId: "CUSA99012", visible: false }, headers: { "sec-fetch-site": "cross-site" },
  }), env, store, FIXED_NOW_MS)).status, 403);

  const initialPrefs = await (await handleMemberPreferences(authed(owner, "/api/member/preferences"), env, store, FIXED_NOW_MS)).json();
  assert.deepEqual(initialPrefs.hiddenTitles, []);
  assert.deepEqual(initialPrefs.items.map(i => i.titleId), ["CUSA99012", "PPSA21567"]);

  const beforeOverview = await (await handleOverview(authed(owner, "/api/view/overview"), env, store, FIXED_NOW_MS)).json();
  assert.equal(beforeOverview.games.length, 2);
  assert.equal(beforeOverview.summary.totals.playtimeSec, 25200);
  assert.equal(beforeOverview.hiddenCount, 0);

  // Hide homebrew app
  const hideRes = await handleMemberPreferences(authed(owner, "/api/member/preferences", {
    method: "POST", body: { titleId: "cusa99012", visible: false },
  }), env, store, FIXED_NOW_MS);
  assert.equal(hideRes.status, 200);
  assert.deepEqual((await hideRes.json()).hiddenTitles, ["CUSA99012"]);

  // Owner visibility endpoint still shows both entries (with hidden flag & cover preserved)
  const afterPrefs = await (await handleMemberPreferences(authed(owner, "/api/member/preferences"), env, store, FIXED_NOW_MS)).json();
  assert.deepEqual(afterPrefs.hiddenTitles, ["CUSA99012"]);
  const hiddenEntry = afterPrefs.items.find(i => i.titleId === "CUSA99012");
  assert.equal(hiddenEntry.hidden, true);
  assert.equal(hiddenEntry.icon, coverObj.h);

  // Overview, games, summary, detail, activity and friend view exclude the hidden app
  const afterOverview = await (await handleOverview(authed(owner, "/api/view/overview"), env, store, FIXED_NOW_MS)).json();
  assert.equal(afterOverview.games.map(g => g.titleId).join(","), "PPSA21567");
  assert.equal(afterOverview.summary.totals.games, 1);
  assert.equal(afterOverview.summary.totals.playtimeSec, 7200);
  assert.equal(afterOverview.summary.totals.trophies.earned, 1);
  assert.equal(afterOverview.hiddenCount, 1);
  assert.notEqual(afterOverview.revision, beforeOverview.revision);

  const viewGames = await (await handleViewJson(authed(owner, "/api/view/games"), env, store, FIXED_NOW_MS, "view/games.json")).json();
  assert.deepEqual(viewGames.games.map(g => g.titleId), ["PPSA21567"]);
  const viewSummary = await (await handleViewJson(authed(owner, "/api/view/summary"), env, store, FIXED_NOW_MS, "view/summary.json")).json();
  assert.equal(viewSummary.totals.games, 1);
  assert.equal(viewSummary.totals.playtimeSec, 7200);
  assert.equal((await handleViewGame(authed(owner, "/api/view/game/CUSA99012"), env, store, FIXED_NOW_MS, "CUSA99012")).status, 404);

  const activityRes = await (await handleActivity(authed(owner, "/api/view/activity"), env, store, FIXED_NOW_MS)).json();
  assert.equal(activityRes.activity.daily[0].seconds, 7200);
  assert.equal(activityRes.activity.trophies.length, 1);

  const friendGames = await (await handleFriendView(authed(friend, `/api/member/friend-view?loginId=${owner.loginId}&kind=games`), env, store, FIXED_NOW_MS)).json();
  assert.deepEqual(friendGames.games.map(g => g.titleId), ["PPSA21567"]);
  assert.equal(friendGames.totals.playtimeSec, 7200);
  assert.equal((await handleFriendView(authed(friend, `/api/member/friend-view?loginId=${owner.loginId}&kind=game&titleId=CUSA99012`), env, store, FIXED_NOW_MS)).status, 404);

  // Restoring brings everything back intact without re-syncing
  const showRes = await handleMemberPreferences(authed(owner, "/api/member/preferences", {
    method: "POST", body: { titleId: "CUSA99012", visible: true },
  }), env, store, FIXED_NOW_MS);
  assert.equal(showRes.status, 200);
  assert.deepEqual((await showRes.json()).hiddenTitles, []);
  const restoredOverview = await (await handleOverview(authed(owner, "/api/view/overview"), env, store, FIXED_NOW_MS)).json();
  assert.equal(restoredOverview.games.length, 2);
  assert.equal(restoredOverview.summary.totals.playtimeSec, 25200);
  assert.equal((await handleViewGame(authed(owner, "/api/view/game/CUSA99012"), env, store, FIXED_NOW_MS, "CUSA99012")).status, 200);
});
