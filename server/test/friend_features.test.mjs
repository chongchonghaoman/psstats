import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { makeFakeStore, makeRequest, putObjectInStore, TEST_TOKEN, FIXED_NOW_MS } from "./helpers.mjs";
import { handleAuthRegister } from "../cloud-functions/api/auth/register.js";
import { googleMember } from "../lib/googleIdentity.js";
import { createSessionToken } from "../lib/viewAuth.js";
import { handleMemberFriends } from "../cloud-functions/api/member/friends.js";
import { handleFriendView, handleFriendImg } from "../lib/friendView.js";
import { handleMemberPrivacy } from "../lib/memberPrivacy.js";
import { handleMemberChat } from "../lib/chat.js";
import { handleMemberFeedback } from "../lib/feedback.js";
import { exportGame, normalizeProfile } from "../lib/memberProfile.js";
import astro from "../dev/sample-view/game/PPSA01650.json" with {type: "json"};

globalThis.fetch = async () => { throw new Error("offline in tests"); };
const env = {PS5_SESSION_SECRET: TEST_TOKEN};
const ORIGIN = "https://ps.metrolabs.mobi";
async function register(store, username) {
  const response = await handleAuthRegister(makeRequest(ORIGIN + "/api/auth/register", {
    method: "POST", headers: {"content-type": "application/json"},
    body: JSON.stringify({username, password: "correct horse battery staple"}),
  }), env, store, FIXED_NOW_MS, "127.0.0.1");
  assert.equal(response.status, 201);
  return (await response.json()).account;
}
function req(account, path, {method = "GET", body, headers = {}} = {}) {
  const token = createSessionToken(TEST_TOKEN, FIXED_NOW_MS, account);
  return makeRequest(ORIGIN + path, {method, headers: {cookie: `ps5s=${token}`, ...(body ? {"content-type": "application/json"} : {}), ...headers},
    body: body ? JSON.stringify(body) : undefined});
}
const friendsCall = (store, account, body) => handleMemberFriends(req(account, "/api/member/friends", {method: "POST", body}), env, store, FIXED_NOW_MS);
async function befriend(store, a, b) {
  const sent = await (await friendsCall(store, a, {action: "request", loginId: b.loginId})).json();
  assert.equal((await friendsCall(store, b, {action: "accept", loginId: a.loginId, requestId: sent.requestId})).status, 200);
}
async function sync(store, account, {cover} = {}) {
  const game = exportGame(astro);
  const profile = normalizeProfile({schema: "ps5stats.profile/1", capturedAt: "2026-12-01T01:30:00Z", profileName: account.username, games: [game]});
  const json = JSON.stringify(profile);
  await store.set(`members/${account.id}/profiles/${String(Date.parse(profile.capturedAt)).padStart(13, "0")}-${createHash("sha256").update(json).digest("hex")}.json`, json);
  if (cover) await store.set(`members/${account.id}/covers.json`, JSON.stringify({covers: {[game.titleId]: cover}}));
  return game;
}
const view = (store, account, query) => handleFriendView(req(account, "/api/member/friend-view?" + query), env, store, FIXED_NOW_MS);

test("friend library: only accepted friends, empty and private states", async () => {
  const store = makeFakeStore();
  const [me, friend, stranger, pending, lazy] = await Promise.all(["Me", "Friend", "Stranger", "Pending", "Lazy"].map(n => register(store, n)));
  await befriend(store, me, friend); await befriend(store, me, lazy);
  const game = await sync(store, friend);
  await sync(store, stranger);
  await sync(store, pending);
  await friendsCall(store, pending, {action: "request", loginId: me.loginId});
  // Not friends: strangers and pending requests get nothing.
  assert.equal((await view(store, me, `loginId=${stranger.loginId}`)).status, 403);
  assert.equal((await view(store, me, `loginId=${pending.loginId}`)).status, 403);
  assert.equal((await view(store, me, `loginId=${me.loginId}`)).status, 400);
  assert.equal((await handleFriendView(makeRequest(ORIGIN + `/api/member/friend-view?loginId=${friend.loginId}`), env, store, FIXED_NOW_MS)).status, 401);
  assert.equal((await handleFriendView(req(me, `/api/member/friend-view?loginId=${friend.loginId}`, {headers: {"sec-fetch-site": "cross-site"}}), env, store, FIXED_NOW_MS)).status, 403);
  // Accepted friend: library and trophies, no internals.
  const library = await (await view(store, me, `loginId=${friend.loginId}&kind=games`)).json();
  assert.equal(library.friend.loginId, friend.loginId);
  assert.equal(library.games.length, 1);
  assert.equal(library.games[0].titleId, game.titleId);
  assert.ok(library.games[0].trophies.earned > 0);
  const text = JSON.stringify(library);
  assert.ok(!text.includes(friend.id) && !text.includes("passwordHash"));
  const detail = await (await view(store, me, `loginId=${friend.loginId}&kind=game&titleId=${game.titleId}`)).json();
  assert.ok(detail.game.trophies.list.length > 0);
  assert.equal(detail.game.sessions, undefined);
  assert.equal(detail.game.dailyPlaytime, undefined);
  assert.equal((await view(store, me, `loginId=${friend.loginId}&kind=game&titleId=PPSA99999`)).status, 404);
  assert.equal((await view(store, me, `loginId=${friend.loginId}&kind=game&titleId=../x`)).status, 400);
  // Friend who never synced.
  const empty = await (await view(store, me, `loginId=${lazy.loginId}`)).json();
  assert.equal(empty.empty, true); assert.equal(empty.games, undefined);
  // Privacy off hides everything but the profile header.
  const privacy = body => handleMemberPrivacy(req(friend, "/api/member/privacy", {method: "POST", body}), env, store, FIXED_NOW_MS);
  assert.equal((await privacy({shareWithFriends: "no"})).status, 400);
  assert.equal((await privacy({shareWithFriends: false})).status, 200);
  assert.equal((await (await handleMemberPrivacy(req(friend, "/api/member/privacy"), env, store, FIXED_NOW_MS)).json()).shareWithFriends, false);
  const hidden = await (await view(store, me, `loginId=${friend.loginId}`)).json();
  assert.equal(hidden.private, true); assert.equal(hidden.games, undefined);
  assert.equal((await view(store, me, `loginId=${friend.loginId}&kind=game&titleId=${game.titleId}`).then(r => r.json())).game, undefined);
  assert.equal((await privacy({shareWithFriends: true})).status, 200);
  assert.equal((await (await view(store, me, `loginId=${friend.loginId}`)).json()).games.length, 1);
  // Removing the friendship closes access again.
  const pair = await (await handleMemberFriends(req(me, "/api/member/friends"), env, store, FIXED_NOW_MS)).json();
  await friendsCall(store, me, {action: "remove", loginId: friend.loginId, requestId: pair.friends.find(p => p.loginId === friend.loginId).requestId});
  assert.equal((await view(store, me, `loginId=${friend.loginId}`)).status, 403);
});

test("Google friends become readable after their id is backfilled on sign-in", async () => {
  const store = makeFakeStore();
  const me = await register(store, "Me");
  const g = (await googleMember(store, {subject: "google-subject-77", name: "Gina"})).account;
  await befriend(store, me, g);
  await store.set(`social/google/numbers/${g.loginId}`, JSON.stringify({loginId: g.loginId, username: g.username})); // legacy record without id
  await sync(store, g);
  assert.equal((await (await view(store, me, `loginId=${g.loginId}`)).json()).empty, true);
  await handleMemberFriends(req(g, "/api/member/friends"), env, store, FIXED_NOW_MS); // sign-in repair
  assert.equal((await (await view(store, me, `loginId=${g.loginId}`)).json()).games.length, 1);
  const directory = JSON.parse(await store.get(`social/google/numbers/${g.loginId}`));
  assert.equal(directory.memberId, g.id);
  const found = await (await handleMemberFriends(req(me, "/api/member/friends?q=" + g.loginId), env, store, FIXED_NOW_MS)).json();
  assert.ok(!JSON.stringify(found).includes(g.id));
});

test("friend covers are gated by friendship and the friend's own cover map", async () => {
  const store = makeFakeStore();
  const [me, friend, stranger] = await Promise.all(["Me", "Friend", "Stranger"].map(n => register(store, n)));
  await befriend(store, me, friend);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("cover-bytes")]);
  const {h} = await putObjectInStore(store, png);
  const other = await putObjectInStore(store, Buffer.concat([png, Buffer.from("other")]));
  await sync(store, friend, {cover: h});
  let allowlistReads = 0;
  const get = store.get;
  store.get = (key, options) => {
    if (key === `members/${friend.id}/covers.json`) allowlistReads++;
    return get(key, options);
  };
  const img = (account, owner, hash) => handleFriendImg(req(account, `/api/member/friend-img?loginId=${owner.loginId}&hash=${hash}&thumb=v1`), env, store, FIXED_NOW_MS);
  const ok = await img(me, friend, h);
  assert.equal(ok.status, 200); assert.equal(ok.headers.get("content-type"), "image/png");
  assert.equal(ok.headers.get("cache-control"), "private, no-store");
  assert.equal((await img(me, friend, other.h)).status, 404);
  assert.equal((await img(stranger, friend, h)).status, 403);
  assert.equal((await img(me, friend, "zz")).status, 404);
  assert.equal(allowlistReads, 1);
  await handleMemberPrivacy(req(friend, "/api/member/privacy", {method:"POST",body:{shareWithFriends:false}}),env,store,FIXED_NOW_MS);
  assert.equal((await img(me, friend, h)).status, 404);
});

test("chat is limited to friends, escaped plain text, ordered, with unread and read cursors", async () => {
  const store = makeFakeStore();
  const [a, b, c] = await Promise.all(["Alice", "Bob", "Carol"].map(n => register(store, n)));
  await befriend(store, a, b);
  let clock = FIXED_NOW_MS;
  const chat = (account, path, body) => handleMemberChat(req(account, "/api/member/chat" + path, {method: body ? "POST" : "GET", body}), env, store, () => clock);
  assert.equal((await chat(a, "", {peer: c.loginId, text: "hi"})).status, 403);
  assert.equal((await chat(a, `?peer=${c.loginId}`)).status, 403);
  assert.equal((await chat(a, "", {peer: b.loginId, text: "   "})).status, 400);
  assert.equal((await chat(a, "", {peer: b.loginId, text: "x".repeat(501)})).status, 400);
  const first = await (await chat(a, "", {peer: b.loginId, text: "<b>你好</b>\u202e"})).json();
  clock += 1000;
  await chat(b, "", {peer: a.loginId, text: "收到"});
  clock += 1000;
  await chat(b, "", {peer: a.loginId, text: "在吗"});
  const list = await (await chat(a, "")).json();
  assert.equal(list.unread, 2); assert.equal(list.conversations[0].last.text, "在吗");
  const thread = await (await chat(a, `?peer=${b.loginId}`)).json();
  assert.deepEqual(thread.messages.map(m => m.text), ["<b>你好</b>", "收到", "在吗"]);
  assert.equal((await (await chat(a, `?peer=${b.loginId}&after=${thread.messages[1].id}`)).json()).messages.length, 1);
  assert.equal((await chat(a, "", {peer: b.loginId, read: true, upTo: thread.messages[2].id})).status, 200);
  assert.equal((await (await chat(a, "")).json()).unread, 0);
  assert.equal((await (await chat(b, `?peer=${a.loginId}`)).json()).peerReadUpTo, thread.messages[2].id);
  assert.ok(first.ok);
  assert.equal((await (await chat(b, "")).json()).unread, 1);
  // 20 per minute
  let limited = 0;
  for (let i = 0; i < 25; i++) if ((await chat(a, "", {peer: b.loginId, text: "m" + i})).status === 429) limited++;
  assert.ok(limited >= 4);
});

test("feedback validates, rate limits and is listed per sender", async () => {
  const store = makeFakeStore();
  const [a, b] = await Promise.all(["Alice", "Bob"].map(n => register(store, n)));
  const send = (account, body) => handleMemberFeedback(req(account, "/api/member/feedback", {method: "POST", body}), env, store, () => FIXED_NOW_MS);
  assert.equal((await send(a, {category: "bogus", message: "hello there"})).status, 400);
  assert.equal((await send(a, {category: "sync", message: "x"})).status, 400);
  assert.equal((await send(a, {category: "sync", message: "同步失败了，怎么办？", contact: "a@example.com"})).status, 200);
  const mine = await (await handleMemberFeedback(req(a, "/api/member/feedback"), env, store, () => FIXED_NOW_MS)).json();
  assert.equal(mine.items.length, 1); assert.equal(mine.items[0].status, "received"); assert.ok(!JSON.stringify(mine).includes("a@example.com"));
  assert.equal((await (await handleMemberFeedback(req(b, "/api/member/feedback"), env, store, () => FIXED_NOW_MS)).json()).items.length, 0);
  for (let i = 0; i < 4; i++) assert.equal((await send(a, {category: "other", message: "message number " + i})).status, 200);
  assert.equal((await send(a, {category: "other", message: "one too many"})).status, 429);
});
