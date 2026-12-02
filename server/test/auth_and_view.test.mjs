import test from "node:test";
import assert from "node:assert/strict";

import { handleAuthLogin } from "../cloud-functions/api/auth/login.js";
import { handleAuthRegister } from "../cloud-functions/api/auth/register.js";
import { handleAuthMe } from "../cloud-functions/api/auth/me.js";
import { handleAuthLogout } from "../cloud-functions/api/auth/logout.js";
import { handleViewJson } from "../cloud-functions/api/view/summary.js";
import { handleViewGame } from "../cloud-functions/api/view/game/[titleId].js";
import { handleViewImg } from "../cloud-functions/api/view/img/[hash].js";
import { createSessionToken, hashPasswordScrypt, SESSION_MAX_AGE_SEC } from "../lib/viewAuth.js";
import { saveProfile } from "../lib/memberStore.js";
import { FIXED_NOW_MS, makeFakeStore, makeRequest, putObjectInStore } from "./helpers.mjs";
const fixtureMember = {kind:"member",id:"1".repeat(32),loginId:"A".repeat(16),username:"fixture"};

function makeViewEnv() {
  // Throwaway test credentials generated inside test (lower N for fast unit test execution)
  const password = "test-only-passphrase";
  const passHash = hashPasswordScrypt(password, { N: 1024, r: 8, p: 1 });
  const secret = "test-session-secret-0123456789abcdef";
  return {
    password,
    env: {
      PS5_VIEW_PASS_HASH: passHash,
      PS5_SESSION_SECRET: secret,
    },
  };
}

function extractCookiePair(setCookieHeader) {
  return String(setCookieHeader || "").split(";")[0];
}

test("unconfigured sign-in is unavailable and anonymous profile reads remain unauthorized", async () => {
  const store = makeFakeStore();
  const loginRes = await handleAuthLogin(
    makeRequest("https://ps.metrolabs.mobi/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ password: "abc" }),
    }),
    {},
    store,
    FIXED_NOW_MS
  );
  assert.equal(loginRes.status, 503);
  assert.equal((await loginRes.json()).error, "auth_unavailable");

  const meRes = await handleAuthMe(makeRequest("https://ps.metrolabs.mobi/api/auth/me"), { PS5_VIEW_PASS_HASH: "scrypt$1024$8$1$a$b" }, store, FIXED_NOW_MS);
  assert.equal(meRes.status, 401);

  const viewRes = await handleViewJson(makeRequest("https://ps.metrolabs.mobi/api/view/summary"), {}, store, FIXED_NOW_MS, "view/summary.json");
  assert.equal(viewRes.status, 401);
});

test("former owner password login is retired and does not issue a session", async () => {
  const store = makeFakeStore();
  const { password, env } = makeViewEnv();
  const response = await handleAuthLogin(makeRequest("https://ps.metrolabs.mobi/api/auth/login", {
    method: "POST", headers: {"Content-Type":"application/json"}, body: JSON.stringify({password})
  }), env, store, FIXED_NOW_MS);
  assert.equal(response.status, 401);
  assert.equal(response.headers.has("set-cookie"), false);
  const oldClient = await handleAuthLogin(makeRequest("https://ps.metrolabs.mobi/api/auth/login", {
    method: "POST", body: JSON.stringify({password})
  }),env,store,FIXED_NOW_MS);
  assert.equal(oldClient.status,415);
  assert.equal(oldClient.headers.has("set-cookie"),false);
});

test("a registered player can sign in and out with an expiring cookie and rate-limited credentials", async () => {
  const env = {PS5_SESSION_SECRET:"local-member-cookie-secret-for-tests-1234"};
  const store = makeFakeStore(), site = "https://ps.metrolabs.mobi/api/auth/";
  const username = "session-player", password = "test-player-password", ip = "203.0.113.12";
  const request = (action, data) => makeRequest(site+action, {
    method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify(data)
  });
  const register = await handleAuthRegister(request("register",{username,password}),env,store,FIXED_NOW_MS);
  assert.equal(register.status,201);
  const member = (await register.json()).account;
  const login = (attempt, time) => handleAuthLogin(request("login",{identity:username,password:attempt}),env,store,time,ip);
  const me = (cookie, time) => handleAuthMe(makeRequest(site+"me",{headers:{cookie}}),env,store,time);
  assert.equal((await login("wrong",FIXED_NOW_MS)).status,401);
  const good = await login(password,FIXED_NOW_MS);
  assert.equal(good.status,200);
  const cookie = good.headers.get("set-cookie"), pair = extractCookiePair(cookie);
  for (const attr of ["HttpOnly","Secure","SameSite=Strict","Max-Age="+SESSION_MAX_AGE_SEC]) assert.ok(cookie.includes(attr));
  const active = await me(pair,FIXED_NOW_MS+60000);
  assert.equal(active.status,200);
  assert.deepEqual((await active.json()).account,member);
  assert.equal((await me(pair.slice(0,-4),FIXED_NOW_MS)).status,401);
  assert.equal((await me(pair,FIXED_NOW_MS+SESSION_MAX_AGE_SEC*1000)).status,401);
  const logout = await handleAuthLogout(request("logout",{}));
  assert.equal(logout.status,200);
  assert.match(logout.headers.get("set-cookie"),/Max-Age=0/);
  for (let i=0; i<10; i++) assert.equal((await login("wrong",FIXED_NOW_MS+i*1000)).status,401);
  assert.equal((await login("wrong",FIXED_NOW_MS+11000)).status,429);
  assert.equal((await login(password,FIXED_NOW_MS+12000)).status,429);
  assert.equal((await login(password,FIXED_NOW_MS+16*60000)).status,200);
});

test("player views expose their own games but cannot read archived objects or icons", async () => {
  const store = makeFakeStore();
  const env = {PS5_SESSION_SECRET:"local-member-view-test-secret-12345678"};

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
  const allowedIcon = await putObjectInStore(store, pngBytes, { deflate: true });
  const secretBlob = await putObjectInStore(store, Buffer.from("not-an-icon-save-data"), { deflate: false });

  await saveProfile(store, fixtureMember, {schema:"ps5stats.profile/1",capturedAt:new Date(FIXED_NOW_MS).toISOString(),
    profileName:"fixture",games:[{titleId:"PPSA21567",name:"Test",platform:"ps5",playtimeSec:0,trophies:{supported:true,total:0,earned:0,list:[]}}]}, FIXED_NOW_MS);
  await store.set("view/icons.json", JSON.stringify({ hashes: [allowedIcon.h] }));

  // Unauthenticated view access -> 401
  const unauthSummary = await handleViewJson(
    makeRequest("https://ps.metrolabs.mobi/api/view/summary"),
    env,
    store,
    FIXED_NOW_MS,
    "view/summary.json"
  );
  assert.equal(unauthSummary.status, 401);

  const cookiePair = "ps5s=" + createSessionToken(env.PS5_SESSION_SECRET, FIXED_NOW_MS, fixtureMember);

  const okSummary = await handleViewJson(
    makeRequest("https://ps.metrolabs.mobi/api/view/summary", { headers: { Cookie: cookiePair } }),
    env,
    store,
    FIXED_NOW_MS,
    "view/summary.json"
  );
  assert.equal(okSummary.status, 200);
  assert.equal(okSummary.headers.get("cache-control"), "private, no-store");
  assert.equal((await okSummary.json()).totals.games, 1);

  const okGame = await handleViewGame(
    makeRequest("https://ps.metrolabs.mobi/api/view/game/PPSA21567", { headers: { Cookie: cookiePair } }),
    env,
    store,
    FIXED_NOW_MS
  );
  assert.equal(okGame.status, 200);
  assert.equal((await okGame.json()).titleId, "PPSA21567");

  const missingGame = await handleViewGame(
    makeRequest("https://ps.metrolabs.mobi/api/view/game/PPSA00000", { headers: { Cookie: cookiePair } }),
    env,
    store,
    FIXED_NOW_MS
  );
  assert.equal(missingGame.status, 404);

  // The retired archive's icon allowlist cannot authorize this player.
  const okImg = await handleViewImg(
    makeRequest(`https://ps.metrolabs.mobi/api/view/img/${allowedIcon.h}`, { headers: { Cookie: cookiePair } }),
    env,
    store,
    FIXED_NOW_MS
  );
  assert.equal(okImg.status, 404);
  assert.equal(okImg.headers.get("cache-control"), "private, no-store");

  // Object NOT in view/icons.json is blocked (404)
  const blockedImg = await handleViewImg(
    makeRequest(`https://ps.metrolabs.mobi/api/view/img/${secretBlob.h}`, { headers: { Cookie: cookiePair } }),
    env,
    store,
    FIXED_NOW_MS
  );
  assert.equal(blockedImg.status, 404);
});
