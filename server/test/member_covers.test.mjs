import test from "node:test";
import assert from "node:assert/strict";
import { handlePairing } from "../lib/deviceHandlers.js";
import { handleDeviceCoverCheck, handleDeviceCoverUpload, handleDeviceSync } from "../lib/profileHandlers.js";
import { handleViewGame, handleViewImg, handleViewJson } from "../lib/viewHandlers.js";
import { mergeMemberCovers } from "../lib/memberStore.js";
import { createSessionToken } from "../lib/viewAuth.js";
import { FIXED_NOW_MS as now, makeFakeStore, putObjectInStore, sha256 } from "./helpers.mjs";

const site = "https://ps.metrolabs.mobi";
const env = { PS5_SESSION_SECRET: "test-cover-upload-member-isolation-secret-key" };
const member = n => ({ kind: "member", id: String(n).repeat(32), loginId: String(n).repeat(16), username: "玩家" + n });
const alice = member(1);
const bob = member(2);

function memberCookie(account) {
  return "ps5s=" + createSessionToken(env.PS5_SESSION_SECRET, now, account);
}

function jsonReq(url, body, headers = {}) {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function pairMember(store, account) {
  const start = await (await handlePairing("start", jsonReq(site + "/api/device/start", {}), env, store, now)).json();
  await handlePairing("approve", jsonReq(site + "/api/device/approve", { userCode: start.userCode }, { cookie: memberCookie(account) }), env, store, now);
  return (await (await handlePairing("poll", jsonReq(site + "/api/device/poll", { deviceCode: start.deviceCode }), env, store, now)).json()).token;
}

test("paired PS5 cover check, upload, deduplication, and per-member isolation", async () => {
  const store = makeFakeStore();
  const tokenAlice = await pairMember(store, alice);
  const tokenBob = await pairMember(store, bob);

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
  const pngHash = sha256(pngBytes);
  const secretBlob = await putObjectInStore(store, Buffer.from("secret save file bytes"), { deflate: false });

  await handleDeviceSync(jsonReq(site + "/api/device/sync", {
    schema: "ps5stats.profile/1",
    capturedAt: new Date(now).toISOString(),
    profileName: "Alice",
    games: [{ titleId: "PPSA08560", name: "双影奇境", platform: "ps5", playtimeSec: 14159 }],
  }, { authorization: "Bearer " + tokenAlice }), env, store, now);

  // Reject non-image or hash mismatch on check/upload
  const checkRes = await handleDeviceCoverCheck(jsonReq(site + "/api/device/cover/check", {
    covers: [
      { titleId: "PPSA08560", sha256: pngHash },
      { titleId: "PPSA01474", sha256: secretBlob.h },
    ],
  }, { authorization: "Bearer " + tokenAlice }), env, store, now);
  assert.equal(checkRes.status, 200);
  // Both must be missing: PPSA08560 not stored yet, PPSA01474 points to non-image save data
  assert.deepEqual((await checkRes.json()).missing, ["PPSA08560", "PPSA01474"]);

  const nonImageUpload = await handleDeviceCoverUpload(new Request(site + "/api/device/cover", {
    method: "POST",
    headers: {
      authorization: "Bearer " + tokenAlice,
      "content-type": "application/octet-stream",
      "x-ps5stats-title-id": "PPSA08560",
      "x-object-sha256": secretBlob.h,
    },
    body: Buffer.from("secret save file bytes"),
  }), env, store, now);
  assert.equal(nonImageUpload.status, 415);

  // Upload genuine PNG for Alice
  const uploadRes = await handleDeviceCoverUpload(new Request(site + "/api/device/cover", {
    method: "POST",
    headers: {
      authorization: "Bearer " + tokenAlice,
      "content-type": "application/octet-stream",
      "x-ps5stats-title-id": "PPSA08560",
      "x-object-sha256": pngHash,
    },
    body: pngBytes,
  }), env, store, now);
  assert.equal(uploadRes.status, 200);

  // View endpoints expose cover hash and allow image download for Alice
  const gamesView = await (await handleViewJson(new Request(site + "/api/view/games", {
    headers: { cookie: memberCookie(alice) },
  }), env, store, now, "view/games.json")).json();
  assert.equal(gamesView.games[0].icon, pngHash);

  const gameDetail = await (await handleViewGame(new Request(site + "/api/view/game/PPSA08560", {
    headers: { cookie: memberCookie(alice) },
  }), env, store, now, "PPSA08560")).json();
  assert.equal(gameDetail.icon, pngHash);

  const imgRes = await handleViewImg(new Request(site + `/api/view/img/${pngHash}`, {
    headers: { cookie: memberCookie(alice) },
  }), env, store, now, pngHash);
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get("content-type"), "image/png");
  assert.equal(imgRes.headers.get("cache-control"), "private, max-age=31536000, immutable");
  assert.equal(imgRes.headers.get("vary"), "Cookie");
  assert.equal(imgRes.headers.get("x-psstats-member"), alice.id);
  assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), pngBytes);

  // Bob cannot view Alice's cover until Bob checks with his own PS5 copy
  const bobBlocked = await handleViewImg(new Request(site + `/api/view/img/${pngHash}`, {
    headers: { cookie: memberCookie(bob) },
  }), env, store, now, pngHash);
  assert.equal(bobBlocked.status, 404);
  assert.equal(bobBlocked.headers.get("cache-control"), "private, no-store");
  assert.equal(bobBlocked.headers.get("x-psstats-member"), null);

  // Bob checks with matching valid image hash -> deduplicated without re-upload
  const bobCheck = await (await handleDeviceCoverCheck(jsonReq(site + "/api/device/cover/check", {
    covers: [{ titleId: "PPSA08560", sha256: pngHash }],
  }, { authorization: "Bearer " + tokenBob }), env, store, now)).json();
  assert.deepEqual(bobCheck.missing, []);
  const bobImg = await handleViewImg(new Request(site + `/api/view/img/${pngHash}`, {
    headers: { cookie: memberCookie(bob) },
  }), env, store, now, pngHash);
  assert.equal(bobImg.status, 200);
  assert.equal(bobImg.headers.get("x-psstats-member"), bob.id);
});

test("concurrent image requests share one allowlist read per store and member", async () => {
  const store = makeFakeStore();
  const otherStore = makeFakeStore();
  const first = await putObjectInStore(store, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const second = await putObjectInStore(store, Buffer.from([0xff, 0xd8, 0xff, 0xdb]));
  const key = `members/${alice.id}/covers.json`;
  await mergeMemberCovers(store, alice, { PPSA00001: first.h, PPSA00002: second.h });
  await putObjectInStore(otherStore, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  let reads = 0;
  let failNextRead = false;
  const get = store.get;
  store.get = async (requested, options) => {
    if (requested === key) {
      reads++;
      if (failNextRead) {
        failNextRead = false;
        throw new Error("temporary storage failure");
      }
    }
    return get(requested, options);
  };
  const image = (hash, clock = now, source = store, cookie = memberCookie(alice)) => handleViewImg(
    new Request(site + "/api/view/img/" + hash, {headers: {cookie}}), env, source, clock
  );
  const concurrent = await Promise.all(Array.from({ length: 16 }, (_, i) => image(i % 2 ? first.h : second.h)));
  assert.ok(concurrent.every(res => res.status === 200));
  assert.equal((await image(first.h, now + 1)).status, 200);
  assert.equal(reads, 1);
  assert.equal((await image(first.h, now, otherStore)).status, 404);
  const anon = await image(first.h, now, store, "");
  assert.equal(anon.status, 401);
  assert.equal(anon.headers.get("cache-control"), "private, no-store");

  await mergeMemberCovers(store, alice, { PPSA00001: second.h });
  assert.equal((await image(first.h)).status, 404);
  assert.equal((await image(second.h)).status, 200);

  // Stand in for a write by another function instance, which has its own cache.
  await store.set(key, JSON.stringify({ covers: { PPSA00001: first.h } }));
  failNextRead = true;
  assert.equal((await image(first.h, now + 11_000)).status, 404);
  assert.equal((await image(first.h, now + 11_001)).status, 200);
  assert.equal((await image(second.h, now + 11_001)).status, 404);
});
