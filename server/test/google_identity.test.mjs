import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, SignJWT } from "jose";
import { handleAuthGoogle } from "../cloud-functions/api/auth/google.js";
import { handleAuthMe } from "../cloud-functions/api/auth/me.js";
import { handleAuthLogin } from "../cloud-functions/api/auth/login.js";
import { handleAuthRegister } from "../cloud-functions/api/auth/register.js";
import { authenticateViewRequest } from "../lib/viewAuth.js";
import { FIXED_NOW_MS as now, makeFakeStore } from "./helpers.mjs";

const site = "https://ps.metrolabs.mobi";
const clientId = "12345-local-test.apps.googleusercontent.com";
const env = {GOOGLE_CLIENT_ID: clientId,
  PS5_SESSION_SECRET: "test-session-key-for-signed-identity-claims"};
const {publicKey, privateKey} = await generateKeyPair("RS256");
const seconds = Math.floor(now / 1000);
const endpoint = site + "/api/auth/google";
const get = cookie => new Request(endpoint, {headers: {cookie: cookie || ""}});
function post(body, cookie = "") {
  return new Request(endpoint, {method: "POST", headers: {"Content-Type": "application/json", origin: site, cookie},
    body: JSON.stringify(body)});
}
async function start(store, config = env) {
  const response = await handleAuthGoogle(get(), config, store, now);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /no-store/);
  const cookie = response.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly/);
  return {...await response.json(), cookie: cookie.split(";")[0]};
}
function credential(nonce, overrides = {}, key = privateKey) {
  return new SignJWT({iss: "https://accounts.google.com", aud: clientId, sub: "sample-subject", given_name: "Alex",
    iat: seconds, exp: seconds + 3600, nonce, ...overrides}).setProtectedHeader({alg: "RS256"}).sign(key);
}
async function finish(store, challenge, overrides = {}, config = env) {
  return handleAuthGoogle(post({credential: await credential(challenge.nonce, overrides)}, challenge.cookie),
    config, store, now, "test-client", publicKey);
}

test("Google is optional and only the public client ID and nonce reach the browser", async () => {
  const store = makeFakeStore();
  for (const bad of ["", "not-a-web-client"]) {
    const config = {...env, GOOGLE_CLIENT_ID: bad};
    const disabled = await handleAuthGoogle(get(), config, store, now);
    assert.deepEqual(await disabled.json(), {enabled: false});
    assert.equal(disabled.headers.has("set-cookie"), false);
    assert.equal((await handleAuthGoogle(post({}), config, store, now)).status, 503);
  }
  const challenge = await start(store);
  assert.equal(challenge.clientId, clientId);
  assert.deepEqual(Object.keys(challenge).sort(), ["clientId", "cookie", "enabled", "expiresIn", "nonce"]);
  const secondTab = await handleAuthGoogle(get(challenge.cookie), env, store, now + 500);
  assert.equal((await secondTab.json()).nonce, challenge.nonce);
  assert.notEqual((await start(store)).nonce, challenge.nonce);
  assert.equal(store.data.size, 0);
});

test("Google creates an isolated member once and returns the same profile after a name, email or session key change", async () => {
  const store = makeFakeStore();
  const local = await handleAuthRegister(post({username: "Alex", password: "local-password"}), env, store, now);
  const localAccount = (await local.json()).account;
  const challenge = await start(store);
  const first = await finish(store, challenge, {email: "sample@example.com"});
  assert.equal(first.status, 201);
  const {account, created} = await first.json();
  assert.equal(created, true); assert.notEqual(account.id, localAccount.id);
  assert.equal(account.username, "Alex"); assert.match(account.loginId, /^G[A-Z2-7]{15}$/);
  const cookies = first.headers.getSetCookie();
  assert.equal(cookies.length, 1);
  assert.match(cookies[0], /^ps5s=.+Max-Age=2592000$/);
  const session = cookies[0].split(";")[0];
  const verified = await handleAuthMe(get(session + "; " + challenge.cookie), env, store, now);
  assert.deepEqual((await verified.json()).account, account);
  assert.equal(verified.headers.getSetCookie().length, 1);
  assert.match(verified.headers.get("Set-Cookie"), /^__Host-ps5google=;.+Max-Age=0$/);
  assert.equal((await handleAuthMe(get(session), env, store, now)).headers.has("Set-Cookie"), false);
  assert.equal((await handleAuthMe(get(challenge.cookie), env, store, now)).headers.has("Set-Cookie"), false);
  assert.deepEqual(authenticateViewRequest(get(session), env, now).account, account);
  const rotated = {...env, PS5_SESSION_SECRET: "a-different-session-signing-key-for-the-test"};
  const returning = await finish(store, await start(store, rotated), {given_name: "New name", email: "new@example.com"}, rotated);
  assert.equal(returning.status, 200);
  assert.deepEqual(await returning.json(), {ok: true, created: false, account});
  const other = await finish(store, await start(store), {sub: "another-player", email: "sample@example.com"});
  assert.notEqual((await other.json()).account.id, account.id);
  assert.equal((await handleAuthLogin(post({username: "Alex", password: "local-password"}), env, store, now)).status, 200);
  assert.equal((await handleAuthLogin(post({loginId: account.loginId, password: "local-password"}), env, store, now)).status, 401);
  for (const [key, value] of store.data) {
    if (key.startsWith("accounts/public/google/")) {
      assert.deepEqual(Object.keys(JSON.parse(value)).sort(), ["id", "kind", "loginId", "username"]);
    }
  }
});

test("simultaneous Google sign-ins select the same member and retry after an interrupted write", async () => {
  const store = makeFakeStore(), challenge = await start(store);
  const attempts = await Promise.all([finish(store, challenge), finish(store, challenge)]);
  const accounts = await Promise.all(attempts.map(async response => (await response.json()).account));
  assert.deepEqual(accounts[0], accounts[1]);
  assert.equal([...store.data.keys()].filter(key => key.startsWith("accounts/public/google/")).length, 1);
  const offline = {...store, set: async () => { throw new Error("store unavailable"); }};
  await assert.rejects(finish(offline, challenge, {sub: "new-player"}), /store unavailable/);
  assert.equal((await finish(store, challenge, {sub: "new-player"})).status, 201);
});

test("signed credentials require this browser, issuer, audience, time window and Google signing key", async () => {
  const store = makeFakeStore(), challenge = await start(store);
  for (const claims of [{nonce: "old"}, {iss: "https://example.org"}, {aud: "other-client"},
    {azp: "other-client"}, {exp: seconds - 120}, {iat: seconds + 120}, {sub: ""}]) {
    const response = await finish(store, challenge, claims);
    assert.equal(response.status, 401);
    assert.equal(response.headers.has("set-cookie"), false);
  }
  const field = {credential: await credential(challenge.nonce)};
  assert.equal((await handleAuthGoogle(post(field), env, store, now, null, publicKey)).status, 401);
  assert.equal((await handleAuthGoogle(post(field, challenge.cookie), env, store, now + 901000, null, publicKey)).status, 401);
  const {publicKey: unrelatedKey} = await generateKeyPair("RS256");
  assert.equal((await handleAuthGoogle(post(field, challenge.cookie), env, store, now, null, unrelatedKey)).status, 401);
  const foreign = new Request(endpoint, {method: "POST", headers: {origin: "https://other.example"}});
  assert.equal((await handleAuthGoogle(foreign, env, store, now)).status, 403);
  const nonJson = new Request(endpoint, {method: "POST", body: "hello"});
  assert.equal((await handleAuthGoogle(nonJson, env, store, now)).status, 415);
  const unavailable = await handleAuthGoogle(post(field, challenge.cookie), env, store, now, null, async () => { throw new TypeError("offline"); });
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).error, "google_unavailable");
  assert.equal([...store.data.keys()].some(key => key.startsWith("accounts/")), false);
});
