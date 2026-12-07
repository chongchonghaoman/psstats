import test from "node:test";
import assert from "node:assert/strict";
import { handleAuthMe } from "../cloud-functions/api/auth/me.js";
import { handleAuthRegister } from "../cloud-functions/api/auth/register.js";
import { handleMemberAvatar } from "../cloud-functions/api/member/avatar.js";
import { handleMemberIdentity } from "../cloud-functions/api/member/identity.js";
import { findPlayers } from "../lib/friendDirectory.js";
import { handlePairing } from "../lib/deviceHandlers.js";
import { handleDeviceSync } from "../lib/profileHandlers.js";
import { accountStore, latestProfile, saveProfile } from "../lib/memberStore.js";
import { createSessionToken } from "../lib/viewAuth.js";
import { FIXED_NOW_MS as now, makeFakeStore, TEST_TOKEN } from "./helpers.mjs";

const jpeg = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAEAAQADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwC0AppAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//2Q==";
const env = {PS5_SESSION_SECRET: TEST_TOKEN};
const site = "https://ps.metrolabs.mobi";
async function member(store, username) {
  const request = new Request(site + "/api/auth/register", {method: "POST", headers: {"Content-Type": "application/json"},
    body: JSON.stringify({username, password: "test-member-password"})});
  return (await (await handleAuthRegister(request, env, store, now)).json()).account;
}
function request(account, url, body, headers) {
  const auth = account ? {cookie: "ps5s=" + createSessionToken(TEST_TOKEN, now, account)} : {};
  return new Request(site + url, {method: body === undefined ? "GET" : "POST",
    headers: {...auth, "content-type": "application/json", ...headers}, body: JSON.stringify(body)});
}
const edit = (store, account, fields, headers) =>
  handleMemberIdentity(request(account, "/api/member/identity", fields, headers), env, store, now);
const photo = (store, caller, target, hash) =>
  handleMemberAvatar(request(caller, "/api/member/avatar?player=" + target.loginId + "&v=" + hash), env, store, now);

test("profile edits persist for an existing session, friends and a later console snapshot", async () => {
  const store = makeFakeStore(), a = await member(store, "old login"), b = await member(store, "viewer");
  const snapshot = {schema: "ps5stats.profile/1", profileName: "Console original", capturedAt: new Date(now-1500).toISOString(), games: []};
  await saveProfile(store, a, snapshot, now);
  const readSummary = () => accountStore(store,a).get("view/summary.json");
  assert.equal((await readSummary()).users[0].name, snapshot.profileName);
  const fields = {revision: "", displayName: "  Cafe\u0301 🌙  ", avatar: jpeg};
  const {account} = await (await edit(store, a, fields)).json();
  assert.equal(account.displayName, "Café 🌙");
  assert.equal(account.username, a.username);
  assert.deepEqual((await (await edit(store, a, fields)).json()).account, account);
  const pair = (action, caller, body) => handlePairing(action, request(caller, "/api/device/"+action, body), env, store, now);
  const challenge = await (await pair("start", null, {})).json();
  assert.equal((await pair("approve", a, {userCode: challenge.userCode})).status, 200);
  const {token} = await (await pair("poll", null, {deviceCode: challenge.deviceCode})).json();
  const subsequent = {...snapshot, capturedAt: new Date(now).toISOString(), profileName: "New console name",
    games: [{titleId: "PPSA12345", name: "Synced title", platform: "ps5", playtimeSec: 7200}]};
  const sync = request(null, "/api/device/sync", subsequent, {authorization: "Bearer "+token});
  assert.equal((await handleDeviceSync(sync, env, store, now)).status, 200);
  const raw = await latestProfile(store, a);
  assert.equal(raw.profileName, subsequent.profileName);
  assert.equal(raw.games[0].name, subsequent.games[0].name);
  assert.equal(raw.games[0].playtimeSec, 7200);
  assert.equal((await readSummary()).users[0].name, account.displayName);
  const me = await handleAuthMe(request(a, "/api/auth/me"), env, store, now);
  assert.deepEqual((await me.json()).account, account);
  const startup = await handleAuthMe(request(a, "/api/auth/me?session=1"), env,
    () => { throw Error("Session validation must not wait on the profile store"); }, now);
  assert.equal(startup.status, 200);
  const session = await startup.json();
  assert.deepEqual(session.account, a);
  assert.ok(session.exp);
  assert.equal((await handleAuthMe(request(null, "/api/auth/me?session=1"), env, store, now)).status, 401);
  const [match] = await findPlayers(store, "café 🌙", b.loginId);
  assert.equal(match.avatarHash, account.avatarHash);
  assert.equal(match.loginId, a.loginId);
  assert.equal((await findPlayers(store, "old login", b.loginId))[0].displayName, account.displayName);
  const result = await photo(store, b, a, account.avatarHash);
  assert.equal(result.headers.get("Content-Type"), "image/jpeg");
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), Buffer.from(jpeg, "base64"));
  assert.equal((await photo(store, null, a, account.avatarHash)).status, 401);
  assert.equal((await photo(store, a, b, account.avatarHash)).status, 404);
  assert.equal((await edit(store, a, {revision: "", displayName: "Stale"})).status, 409);
  const next = await (await edit(store, a, {revision: account.profileRevision, displayName: "Only name"})).json();
  assert.equal(next.account.avatarHash, account.avatarHash);
  assert.equal((await photo(store, b, a, account.avatarHash)).status, 200);
  assert.deepEqual(await findPlayers(store, "café 🌙", b.loginId), []);
  assert.equal([...store.data.keys()].filter(key => key.startsWith("accounts/public/avatars/")).length, 1);
});

test("a photo-only edit keeps the synced name dynamic, malformed or unauthorized edits do not publish", async () => {
  const store = makeFakeStore(), a = await member(store, "registered");
  const fields = {revision: "", avatar: jpeg};
  const {account} = await (await edit(store, a, fields)).json();
  assert.equal(account.displayName, undefined);
  const base = {revision: account.profileRevision};
  const wrongSize = Buffer.from(jpeg, "base64");
  wrongSize.writeUInt16BE(500, wrongSize.indexOf(Buffer.from([255,192])) + 5);
  for (const invalid of [{displayName: " "}, {displayName: "🌙".repeat(33)}, {displayName: "a\u007fb"},
    {avatar: wrongSize.toString("base64")}, {avatar: "bad"}, {loginId: "wrong account"}]) {
    assert.equal((await edit(store, a, {...base, ...invalid})).status, 400);
  }
  assert.equal((await edit(store, null, fields)).status, 401);
  assert.equal((await edit(store, a, fields, {origin: "https://example.org"})).status, 403);
  assert.equal((await edit(store, a, {...base, avatar: "a".repeat(140000)})).status, 413);
  const entitled = await (await edit(store, a, {...base, displayName: "🌙".repeat(32)})).json();
  assert.equal([...entitled.account.displayName].length, 32);
});

test("an interrupted joint save leaves the previous identity visible and can be retried", async () => {
  const base = makeFakeStore(), a = await member(base, "initial");
  let interrupt = true;
  const store = {...base, async set(key, data, opts) {
    if (interrupt && key.startsWith("accounts/public/identity/")) throw new Error("store unavailable");
    await base.set(key, data, opts);
  }};
  const fields = {revision: "", displayName: "New name", avatar: jpeg};
  assert.equal((await edit(store, a, fields)).status, 503);
  assert.deepEqual((await (await handleAuthMe(request(a, "/api/auth/me"), env, store, now)).json()).account, a);
  assert.equal([...base.data.keys()].filter(key => key.startsWith("accounts/public/avatars/")).length, 0);
  interrupt = false;
  const [{status: first}, {status: second}] = await Promise.all([
    edit(store, a, fields), edit(store, a, {...fields, displayName: "Other tab"})]);
  assert.ok([200,409].includes(first) && [200,409].includes(second) && [first,second].includes(200));
  const current = (await (await handleAuthMe(request(a, "/api/auth/me"), env, store, now)).json()).account;
  assert.equal((await photo(store, a, a, current.avatarHash)).status, 200);
  assert.equal([...base.data.keys()].filter(key => key.startsWith("accounts/public/identity/")).length, 1);
});
