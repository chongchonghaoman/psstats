import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import { handleUpload, onRequest } from "../cloud-functions/api/ps5/upload.js";
import { handleHealth } from "../cloud-functions/api/ps5/health.js";

const TEST_TOKEN = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const FIXED_NOW_MS = Date.UTC(2026, 11, 1, 8, 30, 0); // 20261201T083000Z

function makeFakeStore() {
  const data = new Map();
  return {
    data,
    async set(key, value) {
      if (value instanceof ArrayBuffer) {
        data.set(key, Buffer.from(value));
      } else if (ArrayBuffer.isView(value)) {
        data.set(key, Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      } else if (typeof value === "string") {
        data.set(key, Buffer.from(value, "utf8"));
      } else {
        throw new Error(`Unsupported value type for key ${key}`);
      }
    },
    async get(key, options = {}) {
      const buf = data.get(key);
      if (!buf) {
        return null;
      }
      if (options.type === "arrayBuffer") {
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      }
      if (options.type === "json") {
        return JSON.parse(buf.toString("utf8"));
      }
      return buf.toString("utf8");
    },
    async delete(key) {
      data.delete(key);
    },
  };
}

function makeRequest(url, options = {}) {
  return new Request(url, options);
}

test("GET /api/ps5/health returns 200 without auth", async () => {
  const res = handleHealth(makeRequest("https://ps.metrolabs.mobi/api/ps5/health", { method: "GET" }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, { ok: true, service: "ps5stats", version: "0.2.0" });

  const postRes = handleHealth(makeRequest("https://ps.metrolabs.mobi/api/ps5/health", { method: "POST" }));
  assert.equal(postRes.status, 405);
});

test("POST /api/ps5/upload returns 401 when no token is provided", async () => {
  const store = makeFakeStore();
  const req = makeRequest("https://ps.metrolabs.mobi/api/ps5/upload", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: '{"tool":"ps5stats-survey"}',
  });
  const res = await handleUpload(req, { PS5_UPLOAD_TOKEN: TEST_TOKEN }, store, FIXED_NOW_MS);
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("www-authenticate"), "Bearer");
  assert.deepEqual(await res.json(), { ok: false, error: "unauthorized" });
  assert.equal(store.data.size, 0);
});

test("POST /api/ps5/upload returns 401 when wrong token is provided", async () => {
  const store = makeFakeStore();
  const req = makeRequest("https://ps.metrolabs.mobi/api/ps5/upload", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer wrong-token-0123456789abcdef0123456789abcdef",
    },
    body: '{"tool":"ps5stats-survey"}',
  });
  const res = await handleUpload(req, { PS5_UPLOAD_TOKEN: TEST_TOKEN }, store, FIXED_NOW_MS);
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("www-authenticate"), "Bearer");
  assert.deepEqual(await res.json(), { ok: false, error: "unauthorized" });
});

test("POST /api/ps5/upload returns 503 when PS5_UPLOAD_TOKEN is unset or too short", async () => {
  const store = makeFakeStore();
  const req = makeRequest("https://ps.metrolabs.mobi/api/ps5/upload", {
    method: "POST",
    headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    body: "{}",
  });
  const resUnset = await handleUpload(req, {}, store, FIXED_NOW_MS);
  assert.equal(resUnset.status, 503);
  assert.deepEqual(await resUnset.json(), { ok: false, error: "server_not_configured" });

  const resShort = await handleUpload(req, { PS5_UPLOAD_TOKEN: "too-short" }, store, FIXED_NOW_MS);
  assert.equal(resShort.status, 503);
  assert.deepEqual(await resShort.json(), { ok: false, error: "server_not_configured" });
});

test("POST /api/ps5/upload returns 413 on oversized Content-Length or actual body > 5 MiB", async () => {
  const store = makeFakeStore();
  const oversize = 5 * 1024 * 1024 + 1;

  const reqHeaderOversize = makeRequest("https://ps.metrolabs.mobi/api/ps5/upload", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TEST_TOKEN}`,
      "Content-Length": String(oversize),
    },
    body: "{}",
  });
  const res1 = await handleUpload(reqHeaderOversize, { PS5_UPLOAD_TOKEN: TEST_TOKEN }, store, FIXED_NOW_MS);
  assert.equal(res1.status, 413);
  assert.deepEqual(await res1.json(), { ok: false, error: "payload_too_large" });

  const bigBuf = Buffer.alloc(oversize, 0x20);
  const reqBodyOversize = makeRequest("https://ps.metrolabs.mobi/api/ps5/upload", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TEST_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: bigBuf,
  });
  const res2 = await handleUpload(reqBodyOversize, { PS5_UPLOAD_TOKEN: TEST_TOKEN }, store, FIXED_NOW_MS);
  assert.equal(res2.status, 413);
  assert.deepEqual(await res2.json(), { ok: false, error: "payload_too_large" });
});

test("POST /api/ps5/upload returns 400 on bad JSON for single part", async () => {
  const store = makeFakeStore();
  const req = makeRequest("https://ps.metrolabs.mobi/api/ps5/upload", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TEST_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: "{not-valid-json",
  });
  const res = await handleUpload(req, { PS5_UPLOAD_TOKEN: TEST_TOKEN }, store, FIXED_NOW_MS);
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { ok: false, error: "bad_json" });
  assert.equal(store.data.size, 0);
});

test("POST /api/ps5/upload succeeds (200) on single-part JSON and writes payload, meta, latest", async () => {
  const store = makeFakeStore();
  const payload = JSON.stringify({ tool: "ps5stats-survey", version: "0.2.0", schema: 1 });
  const expectedSha = crypto.createHash("sha256").update(payload).digest("hex");

  const req = makeRequest("https://ps.metrolabs.mobi/api/ps5/upload", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TEST_TOKEN}`,
      "Content-Type": "application/json",
      "X-PS5-Kind": "survey",
      "X-PS5-Upload-Id": "abcd1234ef567890",
      "X-PS5-Version": "0.2.0",
    },
    body: payload,
  });

  const res = await handleUpload(req, { PS5_UPLOAD_TOKEN: TEST_TOKEN }, store, FIXED_NOW_MS, "203.0.113.10");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, {
    ok: true,
    complete: true,
    key: "survey/20261201T083000Z-abcd1234ef567890.json",
    bytes: Buffer.byteLength(payload),
    sha256: expectedSha,
  });

  assert.equal(await store.get("survey/20261201T083000Z-abcd1234ef567890.json"), payload);
  const meta = await store.get("meta/20261201T083000Z-abcd1234ef567890.json", { type: "json" });
  const latest = await store.get("latest/survey.json", { type: "json" });
  assert.deepEqual(meta, latest);
  assert.equal(meta.key, "survey/20261201T083000Z-abcd1234ef567890.json");
  assert.equal(meta.kind, "survey");
  assert.equal(meta.bytes, Buffer.byteLength(payload));
  assert.equal(meta.sha256, expectedSha);
  assert.equal(meta.client_ip, "203.0.113.10");
  assert.equal(meta.payload_version, "0.2.0");
  assert.equal(meta.parts, 1);
});

test("POST /api/ps5/upload handles multipart 202 -> 200, reassembles, verifies JSON, and cleans parts", async () => {
  const store = makeFakeStore();
  const fullPayload = JSON.stringify({
    tool: "ps5stats-survey",
    version: "0.2.0",
    entries: ["alpha", "beta", "gamma"],
  });
  const part0 = fullPayload.slice(0, 25);
  const part1 = fullPayload.slice(25, 50);
  const part2 = fullPayload.slice(50);
  const uploadId = "partupload_00112233";

  const makePartReq = (partIdx, body) =>
    makeRequest("https://ps.metrolabs.mobi/api/ps5/upload", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "Content-Type": "application/json",
        "X-PS5-Kind": "survey",
        "X-PS5-Upload-Id": uploadId,
        "X-PS5-Part": String(partIdx),
        "X-PS5-Parts": "3",
        "X-PS5-Version": "0.2.0",
      },
      body,
    });

  const r0 = await handleUpload(makePartReq(0, part0), { PS5_UPLOAD_TOKEN: TEST_TOKEN }, store, FIXED_NOW_MS);
  assert.equal(r0.status, 202);
  assert.deepEqual(await r0.json(), { ok: true, complete: false, received: [0] });

  const r1 = await handleUpload(makePartReq(1, part1), { PS5_UPLOAD_TOKEN: TEST_TOKEN }, store, FIXED_NOW_MS);
  assert.equal(r1.status, 202);
  assert.deepEqual(await r1.json(), { ok: true, complete: false, received: [0, 1] });

  const r2 = await handleUpload(makePartReq(2, part2), { PS5_UPLOAD_TOKEN: TEST_TOKEN }, store, FIXED_NOW_MS, "198.51.100.2");
  assert.equal(r2.status, 200);
  const expectedSha = crypto.createHash("sha256").update(fullPayload).digest("hex");
  assert.deepEqual(await r2.json(), {
    ok: true,
    complete: true,
    key: `survey/20261201T083000Z-${uploadId}.json`,
    bytes: Buffer.byteLength(fullPayload),
    sha256: expectedSha,
  });

  assert.equal(await store.get(`survey/20261201T083000Z-${uploadId}.json`), fullPayload);
  const meta = await store.get(`meta/20261201T083000Z-${uploadId}.json`, { type: "json" });
  assert.equal(meta.parts, 3);
  assert.equal(await store.get(`parts/${uploadId}/0.bin`), null);
  assert.equal(await store.get(`parts/${uploadId}/1.bin`), null);
  assert.equal(await store.get(`parts/${uploadId}/2.bin`), null);
});

test("GET /api/ps5/upload returns 405", async () => {
  const store = makeFakeStore();
  const req = makeRequest("https://ps.metrolabs.mobi/api/ps5/upload", { method: "GET" });
  const res1 = await handleUpload(req, { PS5_UPLOAD_TOKEN: TEST_TOKEN }, store, FIXED_NOW_MS);
  assert.equal(res1.status, 405);
  assert.deepEqual(await res1.json(), { ok: false, error: "method_not_allowed" });

  const res2 = await onRequest({ request: req, env: { PS5_UPLOAD_TOKEN: TEST_TOKEN } });
  assert.equal(res2.status, 405);
  assert.deepEqual(await res2.json(), { ok: false, error: "method_not_allowed" });
});

test("Optional HMAC verification works when header present or PS5_REQUIRE_HMAC=1", async () => {
  const store = makeFakeStore();
  const payload = '{"ok":true}';
  const ts = String(Math.floor(FIXED_NOW_MS / 1000));
  const validSig = crypto.createHmac("sha256", TEST_TOKEN).update(`${ts}\n${payload}`).digest("hex");

  const reqGood = makeRequest("https://ps.metrolabs.mobi/api/ps5/upload", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TEST_TOKEN}`,
      "X-PS5-Timestamp": ts,
      "X-PS5-Signature": validSig,
    },
    body: payload,
  });
  const resGood = await handleUpload(reqGood, { PS5_UPLOAD_TOKEN: TEST_TOKEN, PS5_REQUIRE_HMAC: "1" }, store, FIXED_NOW_MS);
  assert.equal(resGood.status, 200);

  const reqMissing = makeRequest("https://ps.metrolabs.mobi/api/ps5/upload", {
    method: "POST",
    headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    body: payload,
  });
  const resMissing = await handleUpload(reqMissing, { PS5_UPLOAD_TOKEN: TEST_TOKEN, PS5_REQUIRE_HMAC: "1" }, store, FIXED_NOW_MS);
  assert.equal(resMissing.status, 401);

  const reqStale = makeRequest("https://ps.metrolabs.mobi/api/ps5/upload", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TEST_TOKEN}`,
      "X-PS5-Timestamp": String(Number(ts) - 601),
      "X-PS5-Signature": validSig,
    },
    body: payload,
  });
  const resStale = await handleUpload(reqStale, { PS5_UPLOAD_TOKEN: TEST_TOKEN }, store, FIXED_NOW_MS);
  assert.equal(resStale.status, 401);
});
