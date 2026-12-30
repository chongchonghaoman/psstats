// Run after TV_HOST_OUTPUT=/tmp/tv-host sh tv_app/tests/host_test.sh:
// node tv_app/tests/cover_roundtrip.mjs /tmp/tv-host [--bench [--small]]
// For a baseline run, copy this test into the pre-change tree and pass its host binary.
import assert from "node:assert/strict";
import {execFileSync, spawn} from "node:child_process";
import {randomBytes} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, mkdir, readFile, rm, writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {createRequire} from "node:module";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {setTimeout as wait} from "node:timers/promises";
import * as handlers from "../../server/lib/profileHandlers.js";
import {handleDeviceMerge} from "../../server/lib/deviceMerge.js";
import {approvePairing, createPairing, pollPairing} from "../../server/lib/devicePairing.js";
import {makeFakeStore, sha256} from "../../server/test/helpers.mjs";

const require = createRequire(new URL("../../server/package.json", import.meta.url));
const {PNG} = require("pngjs");
const jpeg = require("jpeg-js");
assert.ok(process.argv[2], "pass the HOST_TEST executable as the first argument");
const host = resolve(process.argv[2]);
const benchmark = process.argv.includes("--bench");
const legacy = !handlers.handleDeviceCoverBatchV1;
const member = {kind: "member", id: "4".repeat(32)};
const title = i => "PPSA" + String(i + 1).padStart(5, "0");
const routes = {
  "/api/device/merge": handleDeviceMerge,
  "/api/device/cover/check": handlers.handleDeviceCoverCheck,
  "/api/device/cover": handlers.handleDeviceCoverUpload,
  "/api/device/cover/batch-v1": handlers.handleDeviceCoverBatchV1,
};

// Deterministic, fully decodable fixtures. Block colour patterns reduce
// entropy for the benchmark. The oversized codec cases use per-pixel noise.
function png(width, height, seed, alpha = false, block = 1) {
  const data = Buffer.alloc(width * height * 4);
  let state = seed + 12345;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x % block === 0) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
      }
      const pos = (y * width + x) * 4;
      data[pos] = state;
      data[pos + 1] = state >>> 8;
      data[pos + 2] = state >>> 16;
      data[pos + 3] = alpha === "noise" ? state >>> 24 : alpha ? (x < 4 ? 0 : x < width / 2 ? 128 : 255) : 255;
    }
  }
  return PNG.sync.write({width, height, data}, {deflateLevel: 2, filterType: 0});
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

// The public server currently accepts single covers. Exercise the batch client
// against a protocol fixture as well, reusing real single-cover validation and storage.
async function batchFixture(req, body, slots, env, store) {
  const results = [];
  let offset = body.indexOf(10) + 1;
  for (const {bytes, titleIds, sha256} of slots) {
    const image = body.subarray(offset, offset + bytes);
    offset += bytes;
    let status = 200;
    for (const id of titleIds) {
      const headers = new Headers(req.headers);
      headers.set("content-length", String(bytes));
      headers.set("x-ps5stats-title-id", id);
      headers.set("x-object-sha256", sha256);
      const request = new Request("http://127.0.0.1/api/device/cover", {method: "POST", headers, body: image});
      try {
        status = (await handlers.handleDeviceCoverUpload(request, env, store)).status;
      } catch (err) {
        if (err.message !== "injected failure") throw err;
        status = 500;
      }
      if (status !== 200) break;
    }
    results.push({sha256, status, ok: status === 200});
  }
  return Response.json({ok: true, results});
}

async function trial(images, {rejectFirst, retryOne, expectError, quota, ucp = false} = {}) {
  const simulateBatch = legacy && !benchmark && !process.argv.includes("--compat") && !ucp;
  const root = await mkdtemp(join(tmpdir(), "cover-sync-"));
  const env = {PS5_SESSION_SECRET: randomBytes(32).toString("hex"), PS5_QUOTA_BYTES: quota};
  const blobs = makeFakeStore();
  const start = await createPairing(blobs, env);
  await approvePairing(blobs, env, start.userCode, member);
  const {token} = await pollPairing(blobs, env, start.deviceCode);
  const counts = {checks: 0, singles: 0, batches: 0, uploadBytes: 0, storageCalls: 0, authReads: 0};
  const checks = [], frames = [];
  let begin, finish, serverError, fault = retryOne;
  const store = Object.fromEntries(["get", "set", "list", "getMetadata", "delete"].map(op => [op, async (...args) => {
    counts.storageCalls++;
    if (op === "get" && args[0].startsWith("device/v2/bindings/")) counts.authReads++;
    if (benchmark) await wait(2);
    if (fault && op === "set" && args[0].startsWith("objmeta/")) {
      fault = false;
      throw new Error("injected failure");
    }
    return blobs[op](...args);
  }]));
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      const handler = routes[req.url];
      if (!simulateBatch || !req.url.endsWith("/batch-v1")) assert.equal(typeof handler, "function");
      const parts = [];
      for await (const part of req) parts.push(part);
      const body = Buffer.concat(parts);
      const sync = req.url === "/api/device/merge";
      const batch = req.url.endsWith("/batch-v1");
      const check = req.url.endsWith("/check");
      if (!sync) {
        if (benchmark) await wait(40 + body.length / 5000); // 40 ms/request + 40 Mbit/s
        if (check) {
          counts.checks++;
          checks.push(JSON.parse(body).covers);
        } else {
          counts.uploadBytes += body.length;
          if (batch) {
            counts.batches++;
            assert.ok(body.length <= 4 * 1024 * 1024);
            const end = body.indexOf(10);
            const {covers} = JSON.parse(body.subarray(0, end));
            assert.ok(covers.length >= 1 && covers.length <= 4);
            let offset = end + 1;
            for (const slot of covers) {
              const digest = sha256(body.subarray(offset, offset + slot.bytes));
              assert.equal(digest, slot.sha256);
              for (const id of slot.titleIds) assert.equal(digest, checks.at(-1).find(r => r.titleId === id)?.sha256);
              offset += slot.bytes;
            }
            assert.equal(offset, body.length);
            frames.push(covers);
          } else counts.singles++;
        }
      }
      const request = new Request("http://127.0.0.1" + req.url, {method: "POST", headers: req.headers, body});
      let response = batch && rejectFirst && counts.batches === 1
        ? Response.json({ok: false}, {status: rejectFirst})
        : batch && simulateBatch ? await batchFixture(req, body, frames.at(-1), env, store)
        : await handler(request, env, sync ? blobs : store);
      if (check && simulateBatch && response.ok) {
        response = Response.json({...await response.json(), batchVersion: 1});
      }
      const reply = Buffer.from(await response.arrayBuffer());
      if (sync || benchmark) assert.equal(response.status, 200, reply.toString());
      res.writeHead(response.status, {"content-type": "application/json", "content-length": reply.length});
      if (sync) begin = performance.now();
      res.end(reply);
      if (!sync) finish = performance.now();
    } catch (error) {
      serverError = error;
      res.writeHead(500);
      res.end();
    }
  });
  let child, exit;
  try {
    const port = await listen(server);
    const probe = createServer();
    const tvPort = await listen(probe);
    await new Promise(resolve => probe.close(resolve));
    const uid = "1ea2f4d9";
    const folder = join(root, "data", "ps5stats");
    const mms = join(root, "system_data", "priv", "mms");
    for (const path of [folder, mms, join(root, "user", "home", uid)]) await mkdir(path, {recursive: true});
    await writeFile(join(folder, "device_" + uid + ".json"), JSON.stringify({uid, token}), {mode: 0o600});
    execFileSync("python3", ["-c", [
      "import sqlite3,sys",
      "with sqlite3.connect(sys.argv[1]) as db:",
      " db.execute('CREATE TABLE tbl_iconinfo_1ea2f4d9 (titleId TEXT,titleName TEXT,playedTimeOnConsole INTEGER)')",
      " db.executemany('INSERT INTO tbl_iconinfo_1ea2f4d9 VALUES (?,?,?)',[(t,'Fixture '+t,600) for t in sys.argv[2:]])",
    ].join("\n"), join(mms, "app.db"), ...images.map((_, i) => title(i))]);
    for (const [i, img] of images.entries()) {
      if (ucp && i === 0) {
        const fixtures = fileURLToPath(new URL("../../tests/", import.meta.url));
        execFileSync("python3", ["-B", "-c", [
          "import sys, json",
          "from pathlib import Path",
          "sys.path.insert(0, sys.argv[1])",
          "from make_v1_fixtures import make_ucp, make_t2pd",
          "root, uid, title = Path(sys.argv[2]), sys.argv[3], sys.argv[4]",
          "make_t2pd(str(root/'user/home'/uid/'trophy2/nobackup/data/NPWR77777_00/TRPTITLE.DAT'))",
          "meta = {'metadata': {'titleMetadata': {'name': 'Fixture ' + title}}}",
          "make_ucp(str(root/'user/trophy2/nobackup/conf/NPWR77777_00/TROPHY.UCP'),",
          "         [('tropmeta_en-US.json', json.dumps(meta).encode()), ('icon0_en-US.png', sys.stdin.buffer.read())])",
        ].join("\n"), fixtures, root, uid, title(i)], {input: img});
        continue;
      }
      const dir = join(root, "user", "appmeta", title(i));
      await mkdir(dir, {recursive: true});
      await writeFile(join(dir, "icon0.png"), img);
    }
    child = spawn(host, [], {env: {...process.env, PS5STATS_ROOT: root, PS5STATS_HTTP_PORT: String(tvPort),
      PS5STATS_NO_BROWSER: "1", PS5STATS_PLAYER_TEST_PORT: String(port)}, stdio: ["ignore", "ignore", "inherit"]});
    exit = once(child, "exit");
    let log = "";
    const deadline = Date.now() + (benchmark ? 120_000 : 20_000);
    const done = expectError ? /covers checked=.* ok=0/ : /covers checked=.* ok=1/;
    while (Date.now() < deadline && !serverError && child.exitCode === null) {
      log = await readFile(join(folder, "psstats.log"), "utf8").catch(() => "");
      if (done.test(log)) break;
      await wait(10);
    }
    if (serverError) throw serverError;
    assert.match(log, done);
    const covers = (await blobs.get("members/" + member.id + "/covers.json", {type: "json"}))?.covers ?? {};
    const objects = [...blobs.data].filter(([key]) => key.startsWith("obj/"));
    const bytes = objects.reduce((sum, [, data]) => sum + data.length, 0);
    const usage = await blobs.get("stats/usage.json", {type: "json"}) ?? {objects: 0, bytes: 0};
    assert.deepEqual(usage, {objects: objects.length, bytes});
    if (!expectError) {
      assert.equal(Object.keys(covers).length, images.length);
      for (const {titleId, sha256: hash} of checks[0]) assert.equal(covers[titleId], hash);
    }
    const results = images.map((_, i) => blobs.data.get("obj/" + covers[title(i)]));
    return {log, results, frames, counts: {...counts, imageBytes: bytes, titles: Object.keys(covers).length,
      objects: objects.length, elapsedMs: Math.round(finish - begin)}};
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
      try { await exit; } finally { clearTimeout(timer); }
    }
    server.close();
    await rm(root, {force: true, recursive: true});
  }
}

if (benchmark) {
  const small = process.argv.includes("--small");
  const images = Array.from({length: 100}, (_, i) => small ? png(96, 96, i) : png(640, 480, i, false, 4));
  const sourceBytes = images.reduce((sum, buf) => sum + buf.length, 0);
  const corpus = sha256(Buffer.concat(images));
  const {counts} = await trial(images);
  assert.equal(counts.objects, 100);
  assert.equal(counts.checks, 1);
  assert.equal(counts.batches, legacy ? 0 : 25);
  assert.equal(counts.singles, legacy ? 100 : 0);
  assert.equal(counts.authReads, counts.batches + counts.singles + 1);
  if (small) assert.equal(counts.imageBytes, sourceBytes);
  console.log(JSON.stringify({legacy, small, corpus, sourceBytes, ...counts}));
} else if (process.argv.includes("--compat")) {
  const test = await trial(Array.from({length: 8}, (_, i) => png(48, 48, i)));
  assert.equal(test.counts.singles, 8);
  assert.equal(test.counts.batches, 0);
  assert.equal(test.counts.objects, 8);
  console.log("PASS cross-version client/server", {oldServer: legacy, ...test.counts});
} else {
  const icon = png(64, 64, 33);
  const real = await trial([icon], {ucp: true});
  assert.deepEqual(real.results[0], icon);
  assert.equal(real.counts.singles, legacy ? 1 : 0);
  assert.equal(real.counts.batches, legacy ? 0 : 1);
  console.log("PASS localized trophy cover synced under its game ID with the repository server");
  if (legacy) console.log("Testing batch behavior with a local protocol fixture");
  const opaque = png(1024, 768, 20), alpha = png(768, 1024, 30, true);
  const small = png(48, 32, 40);
  const compact = PNG.sync.write({width: 128, height: 128, data: Buffer.alloc(128 * 128 * 4, 255)});
  assert.ok(opaque.length > 2097152 && alpha.length > 2097152);
  const test = await trial([opaque, alpha, small, compact, opaque, png(400, 320, 50)]);
  const [first, second, third, fourth, duplicate, sixth] = test.results;
  assert.equal(test.counts.batches, 2);
  assert.equal(test.counts.objects, 5);
  assert.deepEqual(test.frames[0][0].titleIds, [title(0), title(4)]);
  assert.deepEqual(first, duplicate);
  assert.deepEqual(small, third);
  assert.deepEqual(compact, fourth);
  const rgb = jpeg.decode(first), rgba = PNG.sync.read(second), normal = jpeg.decode(sixth);
  assert.deepEqual([rgb.width, rgb.height, normal.width, normal.height], [512, 384, 400, 320]);
  // stb JPEG q82 scales the first and last luma quantizers (16, 99) to 6 and 36.
  const dqt = first.indexOf(Buffer.from([255, 219]));
  assert.ok(dqt > 0);
  assert.deepEqual([first[dqt + 5], first[dqt + 68]], [6, 36]);
  assert.deepEqual([rgba.width, rgba.height, rgba.data[3], rgba.data[403], rgba.data.at(-1)], [384, 512, 0, 128, 255]);
  assert.ok(first.length < opaque.length && second.length < alpha.length);
  console.log("PASS oversized opaque + transparent", [opaque.length, first.length, alpha.length, second.length],
    "JPEG q82, PNG alpha, no upscaling, small originals, duplicate aliases");
  const sample = Array.from({length: 6}, (_, i) => png(48, 48, i));
  const split = await trial(sample, {rejectFirst: 413});
  assert.deepEqual(split.frames.map(f => f.length), [4, 2, 2, 2]);
  const fallback = await trial(sample, {rejectFirst: 404});
  assert.deepEqual([fallback.counts.batches, fallback.counts.singles], [1, 6]);
  const denied = await trial(sample, {rejectFirst: 401, expectError: true});
  assert.equal(denied.counts.batches, 1);
  assert.equal(denied.counts.titles, 0);
  const full = await trial(sample, {quota: 0, expectError: true});
  assert.equal(full.counts.batches, 1);
  assert.equal(full.counts.titles, 0);
  console.log("PASS 413 split, 404 fallback, 401 and 507 stop");
  const retry = await trial(sample, {retryOne: true});
  assert.equal(retry.counts.checks, 2);
  assert.deepEqual(retry.frames.map(f => f.length), [4, 2, 1]);
  assert.match(retry.log, /covers checked=6 uploaded=5 ok=0/);
  const broken = await trial([small, Buffer.alloc(2097153), Buffer.alloc(0)], {expectError: true});
  assert.match(broken.log, /conversion failed/);
  assert.match(broken.log, /read failed/);
  assert.equal(broken.counts.titles, 1);
  console.log("PASS partial failure, retry only missing, oversize and unreadable failures reported");
  const heavy = await trial(Array.from({length: 10}, (_, i) => png(512, 512, i, "noise")));
  assert.ok(heavy.counts.imageBytes > 8 * 1024 * 1024);
  assert.deepEqual(heavy.frames.map(f => f.length), [3, 3, 3, 1]);
  console.log("PASS byte-limited batches and cache overflow rehash", heavy.frames.map(f => f.length));
}
