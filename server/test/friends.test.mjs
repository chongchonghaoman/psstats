import test from "node:test";
import assert from "node:assert/strict";
import { makeFakeStore, makeRequest, TEST_TOKEN, FIXED_NOW_MS } from "./helpers.mjs";
import { handleAuthRegister } from "../cloud-functions/api/auth/register.js";
import { googleMember } from "../lib/googleIdentity.js";
import { createSessionToken } from "../lib/viewAuth.js";
import { handleMemberFriends } from "../cloud-functions/api/member/friends.js";

const env = { PS5_SESSION_SECRET: TEST_TOKEN };
async function register(store, username) {
  const request = makeRequest("https://ps.metrolabs.mobi/api/auth/register", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: "correct horse battery staple" }),
  });
  const response = await handleAuthRegister(request, env, store, FIXED_NOW_MS, "127.0.0.1");
  assert.equal(response.status, 201);
  return (await response.json()).account;
}
async function google(store, subject, name) {
  return (await googleMember(store, { subject, name })).account;
}
function request(account, method = "GET", path = "/api/member/friends", body, headers = {}) {
  const token = createSessionToken(TEST_TOKEN, FIXED_NOW_MS, account);
  return makeRequest(`https://ps.metrolabs.mobi${path}`, {
    method,
    headers: {
      cookie: `ps5s=${token}`,
      ...(body ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}
const call = (store, account, method, path, body, headers) =>
  handleMemberFriends(request(account, method, path, body, headers), env, store, FIXED_NOW_MS);
const body = response => response.json();

test("auth, same-origin and content-type controls", async () => {
  const store = makeFakeStore();
  const alice = await register(store, "Alice");
  const bob = await register(store, "Bob");
  assert.equal((await handleMemberFriends(makeRequest("https://ps.metrolabs.mobi/api/member/friends"), env, store, FIXED_NOW_MS)).status, 401);
  assert.equal((await call(store, alice, "POST", "/api/member/friends", { action: "request", loginId: bob.loginId }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await call(store, alice, "POST", "/api/member/friends", { action: "request", loginId: bob.loginId }, { "content-type": "text/plain" })).status, 415);
});

test("real password and Google members can search and accept once", async () => {
  const store = makeFakeStore();
  const alice = await register(store, "Alice");
  const bob = await google(store, "google-subject-1", "张三");
  const search = await body(await call(store, alice, "GET", `/api/member/friends?q=${bob.loginId.toLowerCase()}`));
  assert.deepEqual(search.players.map(({ loginId, username, state }) => ({ loginId, username, state })), [{ loginId: bob.loginId, username: bob.username, state: "none" }]);
  const offer = await body(await call(store, alice, "POST", "/api/member/friends", { action: "request", loginId: bob.loginId }));
  assert.equal((await call(store, bob, "POST", "/api/member/friends", { action: "accept", loginId: alice.loginId, requestId: offer.requestId })).status, 200);
  assert.equal((await body(await call(store, alice))).friends[0].loginId, bob.loginId);
  assert.equal((await body(await call(store, bob))).friends[0].loginId, alice.loginId);
});

test("simultaneous sends leave one pending request and one approval is decisive", async () => {
  const store = makeFakeStore();
  const alice = await register(store, "Alice");
  const bob = await register(store, "Bob");
  const [one, two] = await Promise.all([
    call(store, alice, "POST", "/api/member/friends", { action: "request", loginId: bob.loginId }),
    call(store, bob, "POST", "/api/member/friends", { action: "request", loginId: alice.loginId }),
  ]);
  assert.equal(one.status, 200); assert.equal(two.status, 200);
  const a = await body(await call(store, alice)); const b = await body(await call(store, bob));
  assert.equal(a.incoming.length + a.outgoing.length, 1);
  assert.equal(b.incoming.length + b.outgoing.length, 1);
  const recipient=a.incoming.length ? alice : bob, sender=a.incoming.length ? bob : alice;
  const offer=(a.incoming[0]||b.incoming[0]).requestId;
  assert.equal((await call(store,recipient,"POST","/api/member/friends",{action:"accept",loginId:sender.loginId,requestId:offer})).status,200);
  for (const member of [alice,bob]) assert.equal((await body(await call(store,member))).friends.length,1);
});

test("cancel and remove invalidate old request ids across re-request", async () => {
  const store = makeFakeStore();
  const alice = await register(store, "Alice");
  const bob = await register(store, "Bob");
  const first = await body(await call(store, alice, "POST", "/api/member/friends", { action: "request", loginId: bob.loginId }));
  assert.equal((await call(store, alice, "POST", "/api/member/friends", { action: "cancel", loginId: bob.loginId, requestId: first.requestId })).status, 200);
  const second = await body(await call(store, alice, "POST", "/api/member/friends", { action: "request", loginId: bob.loginId }));
  assert.notEqual(second.requestId, first.requestId);
  assert.equal((await call(store, bob, "POST", "/api/member/friends", { action: "accept", loginId: alice.loginId, requestId: first.requestId })).status, 409);
  assert.equal((await call(store, bob, "POST", "/api/member/friends", { action: "accept", loginId: alice.loginId, requestId: second.requestId })).status, 200);
  const removal = { action:"remove", loginId:bob.loginId, requestId:second.requestId };
  assert.equal((await call(store, alice, "POST", "/api/member/friends", removal)).status, 200);
  assert.equal((await call(store, alice, "POST", "/api/member/friends", removal)).status, 200);
  assert.equal((await body(await call(store,bob))).friends.length,0);
  const third = await body(await call(store,bob,"POST","/api/member/friends",{action:"request",loginId:alice.loginId}));
  assert.notEqual(third.requestId,second.requestId);
  assert.equal((await call(store,alice,"POST","/api/member/friends",removal)).status,409);
  assert.equal((await body(await call(store,alice))).incoming[0].requestId,third.requestId);
});

test("unrelated members cannot list or mutate another pair", async () => {
  const store = makeFakeStore();
  const alice = await register(store, "Alice");
  const bob = await register(store, "Bob");
  const carol = await register(store, "Carol");
  await call(store, alice, "POST", "/api/member/friends", { action: "request", loginId: bob.loginId });
  const result = await body(await call(store, carol));
  assert.deepEqual(result, { friends: [], incoming: [], outgoing: [] });
  assert.equal((await call(store, carol, "POST", "/api/member/friends", { action: "accept", loginId: alice.loginId, requestId: "not-valid" })).status, 409);
});

test("index write failure does not create an offer and retry succeeds", async () => {
  const base = makeFakeStore();
  const alice = await register(base, "Alice");
  const bob = await register(base, "Bob");
  let failed = true;
  const store = { ...base, async set(key, value) {
    if (failed && key.startsWith("social/peers/"+bob.loginId+"/")) { failed = false; throw new Error("index unavailable"); }
    return base.set(key,value);
  } };
  const failedResponse = await call(store, alice, "POST", "/api/member/friends", { action: "request", loginId: bob.loginId });
  assert.ok(failedResponse.status >= 500);
  assert.deepEqual(await body(await call(store, alice)), { friends: [], incoming: [], outgoing: [] });
  assert.equal((await call(store, alice, "POST", "/api/member/friends", { action: "request", loginId: bob.loginId })).status, 200);
});
