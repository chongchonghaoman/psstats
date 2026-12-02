import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";

import { handleObjectsCheck } from "../cloud-functions/api/ps5/objects/check.js";
import { handleObjectUpload } from "../cloud-functions/api/ps5/object.js";
import { FIXED_NOW_MS, makeFakeStore, makeRequest, sha256, TEST_TOKEN } from "./helpers.mjs";

test("objects/check enforces auth, method, and validates hashes", async () => {
  const store = makeFakeStore();
  const env = { PS5_UPLOAD_TOKEN: TEST_TOKEN };

  const getRes = await handleObjectsCheck(makeRequest("https://ps.metrolabs.mobi/api/ps5/objects/check", { method: "GET" }), env, store);
  assert.equal(getRes.status, 405);

  const noAuth = await handleObjectsCheck(
    makeRequest("https://ps.metrolabs.mobi/api/ps5/objects/check", {
      method: "POST",
      body: JSON.stringify({ hashes: [] }),
    }),
    env,
    store
  );
  assert.equal(noAuth.status, 401);

  const badHash = await handleObjectsCheck(
    makeRequest("https://ps.metrolabs.mobi/api/ps5/objects/check", {
      method: "POST",
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      body: JSON.stringify({ hashes: ["not-a-sha"] }),
    }),
    env,
    store
  );
  assert.equal(badHash.status, 400);

  const tooMany = new Array(501).fill("0".repeat(64));
  const tooManyRes = await handleObjectsCheck(
    makeRequest("https://ps.metrolabs.mobi/api/ps5/objects/check", {
      method: "POST",
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      body: JSON.stringify({ hashes: tooMany }),
    }),
    env,
    store
  );
  assert.equal(tooManyRes.status, 400);
});

test("object upload supports identity + deflate, dedupe, and usage tracking", async () => {
  const store = makeFakeStore();
  const env = { PS5_UPLOAD_TOKEN: TEST_TOKEN };

  const raw1 = Buffer.from("hello ps5stats object one");
  const h1 = sha256(raw1);

  const raw2 = Buffer.from("hello ps5stats object two ".repeat(20));
  const h2 = sha256(raw2);
  const def2 = zlib.deflateSync(raw2, { level: 1 });

  // Initial check: both missing
  const check1 = await handleObjectsCheck(
    makeRequest("https://ps.metrolabs.mobi/api/ps5/objects/check", {
      method: "POST",
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      body: JSON.stringify({ hashes: [h1.toUpperCase(), h2, h1] }),
    }),
    env,
    store
  );
  assert.equal(check1.status, 200);
  const check1Body = await check1.json();
  assert.deepEqual(check1Body.missing, [h1, h2]);
  assert.deepEqual(check1Body.quota, { used: 0, limit: 900 * 1024 * 1024 });

  // Upload h1 (identity)
  const up1 = await handleObjectUpload(
    makeRequest("https://ps.metrolabs.mobi/api/ps5/object", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "X-Object-Sha256": h1,
        "X-Object-Raw-Size": String(raw1.byteLength),
        "X-Object-Encoding": "identity",
      },
      body: raw1,
    }),
    env,
    store,
    FIXED_NOW_MS
  );
  assert.equal(up1.status, 200);
  assert.deepEqual(await up1.json(), {
    ok: true,
    stored: true,
    existing: false,
    sha256: h1,
    raw: raw1.byteLength,
    bytes: raw1.byteLength,
  });

  // Upload h1 again (dedupe)
  const up1Dup = await handleObjectUpload(
    makeRequest("https://ps.metrolabs.mobi/api/ps5/object", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "X-Object-Sha256": h1,
        "X-Object-Raw-Size": String(raw1.byteLength),
        "X-Object-Encoding": "identity",
      },
      body: raw1,
    }),
    env,
    store,
    FIXED_NOW_MS
  );
  assert.equal(up1Dup.status, 200);
  const dupBody = await up1Dup.json();
  assert.equal(dupBody.ok, true);
  assert.equal(dupBody.stored, false);
  assert.equal(dupBody.existing, true);

  // Upload h2 (deflate)
  const up2 = await handleObjectUpload(
    makeRequest("https://ps.metrolabs.mobi/api/ps5/object", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "X-Object-Sha256": h2,
        "X-Object-Raw-Size": String(raw2.byteLength),
        "X-Object-Encoding": "deflate",
      },
      body: def2,
    }),
    env,
    store,
    FIXED_NOW_MS
  );
  assert.equal(up2.status, 200);
  const up2Body = await up2.json();
  assert.equal(up2Body.stored, true);
  assert.equal(up2Body.bytes, def2.byteLength);

  // Check again: none missing, usage updated accurately without double-counting dedupe
  const check2 = await handleObjectsCheck(
    makeRequest("https://ps.metrolabs.mobi/api/ps5/objects/check", {
      method: "POST",
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      body: JSON.stringify({ hashes: [h1, h2] }),
    }),
    env,
    store
  );
  assert.equal(check2.status, 200);
  const check2Body = await check2.json();
  assert.deepEqual(check2Body.missing, []);
  assert.equal(check2Body.quota.used, raw1.byteLength + def2.byteLength);

  const usage = await store.get("stats/usage.json", { type: "json" });
  assert.deepEqual(usage, { bytes: raw1.byteLength + def2.byteLength, objects: 2 });
  const meta2 = await store.get(`objmeta/${h2}.json`, { type: "json" });
  assert.equal(meta2.enc, "deflate");
  assert.equal(meta2.raw, raw2.byteLength);
  assert.equal(meta2.stored, def2.byteLength);
});

test("object upload rejects hash mismatch, raw size mismatch, corrupt deflate, and enforces quota 507", async () => {
  const store = makeFakeStore();
  const raw = Buffer.from("quota test payload");
  const h = sha256(raw);
  const env = { PS5_UPLOAD_TOKEN: TEST_TOKEN, PS5_QUOTA_BYTES: String(raw.byteLength) };

  // Hash mismatch
  const badHash = await handleObjectUpload(
    makeRequest("https://ps.metrolabs.mobi/api/ps5/object", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "X-Object-Sha256": "f".repeat(64),
        "X-Object-Raw-Size": String(raw.byteLength),
        "X-Object-Encoding": "identity",
      },
      body: raw,
    }),
    env,
    store,
    FIXED_NOW_MS
  );
  assert.equal(badHash.status, 400);
  assert.equal((await badHash.json()).error, "hash_mismatch");

  // Raw size mismatch
  const badSize = await handleObjectUpload(
    makeRequest("https://ps.metrolabs.mobi/api/ps5/object", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "X-Object-Sha256": h,
        "X-Object-Raw-Size": String(raw.byteLength + 1),
        "X-Object-Encoding": "identity",
      },
      body: raw,
    }),
    env,
    store,
    FIXED_NOW_MS
  );
  assert.equal(badSize.status, 400);
  assert.equal((await badSize.json()).error, "hash_mismatch");

  // Corrupt deflate
  const badDeflate = await handleObjectUpload(
    makeRequest("https://ps.metrolabs.mobi/api/ps5/object", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "X-Object-Sha256": h,
        "X-Object-Raw-Size": String(raw.byteLength),
        "X-Object-Encoding": "deflate",
      },
      body: Buffer.from("not valid zlib"),
    }),
    env,
    store,
    FIXED_NOW_MS
  );
  assert.equal(badDeflate.status, 400);
  assert.equal((await badDeflate.json()).error, "hash_mismatch");

  // Fill exact quota
  const ok1 = await handleObjectUpload(
    makeRequest("https://ps.metrolabs.mobi/api/ps5/object", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "X-Object-Sha256": h,
        "X-Object-Raw-Size": String(raw.byteLength),
        "X-Object-Encoding": "identity",
      },
      body: raw,
    }),
    env,
    store,
    FIXED_NOW_MS
  );
  assert.equal(ok1.status, 200);

  // Dedupe still succeeds at 100% quota
  const dupAtLimit = await handleObjectUpload(
    makeRequest("https://ps.metrolabs.mobi/api/ps5/object", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "X-Object-Sha256": h,
        "X-Object-Raw-Size": String(raw.byteLength),
        "X-Object-Encoding": "identity",
      },
      body: raw,
    }),
    env,
    store,
    FIXED_NOW_MS
  );
  assert.equal(dupAtLimit.status, 200);
  assert.equal((await dupAtLimit.json()).stored, false);

  // New object exceeds quota -> 507 before storing
  const extra = Buffer.from("x");
  const extraHash = sha256(extra);
  const overQuota = await handleObjectUpload(
    makeRequest("https://ps.metrolabs.mobi/api/ps5/object", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "X-Object-Sha256": extraHash,
        "X-Object-Raw-Size": "1",
        "X-Object-Encoding": "identity",
      },
      body: extra,
    }),
    env,
    store,
    FIXED_NOW_MS
  );
  assert.equal(overQuota.status, 507);
  assert.equal((await overQuota.json()).error, "quota_exceeded");
  assert.equal(await store.get(`obj/${extraHash}`), null);
});
