import assert from "node:assert/strict";
import {execFile, execFileSync} from "node:child_process";
import {randomBytes} from "node:crypto";
import {mkdtemp, mkdir, readdir, rename, rm, writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {promisify} from "node:util";
import {handleAuthRegister} from "../server/cloud-functions/api/auth/register.js";
import {handlePairing} from "../server/lib/deviceHandlers.js";
import {handleDeviceSync, handleMemberProfile} from "../server/lib/profileHandlers.js";
import {handleViewGame} from "../server/lib/viewHandlers.js";
import {hashPasswordScrypt} from "../server/lib/viewAuth.js";
import {makeFakeStore} from "../server/test/helpers.mjs";

const binary = process.argv[2];
assert.ok(binary, "a compiled HOST_TEST client is required");
const site = "https://ps.metrolabs.mobi";
const store = makeFakeStore();
const env = {
  PS5_SESSION_SECRET: randomBytes(32).toString("hex"),
  PS5_VIEW_PASS_HASH: hashPasswordScrypt("owner-fixture", {N: 1024})
};
const run = promisify(execFile);
const folder = await mkdtemp(join(tmpdir(), "psstats-player-"));
const titleId = "PPSA21567";
const playerDir = join(folder, "user", "home");
const dbDir = join(folder, "system_data", "priv", "mms");
function request(route, cookie, body) {
  const headers = new Headers({"Content-Type": "application/json"});
  if (cookie) headers.set("cookie", cookie);
  return new Request(site + route, {method: body === undefined ? "GET" : "POST", headers,
    body: body === undefined ? undefined : JSON.stringify(body)});
}
async function register(name) {
  const r = await handleAuthRegister(request("/api/auth/register", null,
    {username: name, password: "integration-only-password"}), env, store);
  assert.equal(r.status, 201);
  return r.headers.get("set-cookie").split(";", 1)[0];
}
async function detail(cookie) {
  const r = await handleViewGame(request("/api/view/game/" + titleId, cookie), env, store, Date.now, titleId);
  assert.equal(r.status, 200);
  return r.json();
}
function writeGameTime(seconds) {
  execFileSync("python3", ["-c", `
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("CREATE TABLE IF NOT EXISTS tbl_iconinfo_01234567 (titleId TEXT PRIMARY KEY, titleName TEXT, playedTimeOnConsole INTEGER, lastPlayedDate TEXT)")
    db.executemany("INSERT OR REPLACE INTO tbl_iconinfo_01234567 VALUES (?,?,?,?)", [
        ("PPSA21567", "Black Myth: Wukong", int(sys.argv[2]), "2025-01-02 13:45:00.000"),
        ("CUSA08392", "PS4 Sample Game", 1800, None),
        ("NPXS40037", "PlayStation Plus", 5, None),
        ("PPSA09730", "PPSA09730", 25, None),
        ("PPSA09999", "YouTube", 31, None)
    ])
`, join(dbDir, "app.db"), String(seconds)]);
}

let active;
let serverFailure;
let gameTimer;
async function route(incoming) {
  const {url, method, headers} = incoming;
  // Development environments can probe new loopback listeners. They never get
  // a game data response; all requests using the client user agent are checked.
  if (["GET", "HEAD"].includes(method) && !headers["user-agent"]?.startsWith("ps5stats/")) {
    return new Response(null, {status: 404});
  }
  const paths = ["/api/device/start", "/api/device/poll", "/api/device/sync"];
  const pathname = String(url).split("?")[0].replace(/[a-zA-Z0-9_-]{26,}/g, "[omitted]");
  assert.ok(paths.includes(url), "unexpected local request " + method + " " + pathname.slice(0, 100) + " during " + active?.mode);
  assert.equal(method, "POST");
  assert.ok(!headers.cookie, "the client cannot borrow a web session cookie");
  const chunks = [];
  for await (const chunk of incoming) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  const req = new Request(site + url, {method, headers, body: bytes});
  const input = JSON.parse(bytes);
  if (url === "/api/device/sync") {
    assert.ok(active.approved && active.mode !== "switch");
    assert.deepEqual(Object.keys(input).sort(), ["capturedAt", "games", "schema"]);
    assert.equal(input.schema, "ps5stats.playtime/1");
    assert.deepEqual(input.games.map(g => g.titleId), ["CUSA08392", titleId]);
    assert.deepEqual(input.games[0], {titleId: "CUSA08392", name: "PS4 Sample Game", platform: "ps4", playtimeSec: 1800});
    assert.deepEqual(input.games[1], {titleId, name: "Black Myth: Wukong", platform: "ps5",
      playtimeSec: active.seconds, lastPlayed: "2025-01-02T13:45:00.000Z"});
    assert.ok(/^Bearer psd2\./.test(headers.authorization), "missing paired device token");
    const receipt = await handleDeviceSync(req, env, store);
    if (active.mode === "periodic" && receipt.status === 200) {
      active.uploads++;
      if (active.uploads === 1) {
        gameTimer = setTimeout(() => {
          active.seconds += 600;
          writeGameTime(active.seconds);
        }, 2400);
      } else {
        assert.equal(active.seconds, 39600, "unchanged game time was sent twice");
        await mkdir(join(playerDir, "00000001"));
      }
    }
    active.events.push("sync-" + receipt.status);
    return receipt;
  }
  assert.ok(!headers.authorization);
  const action = url.endsWith("/start") ? "start" : "poll";
  const reply = await handlePairing(action, req, env, store);
  active.events.push(action + "-" + reply.status);
  if (action === "start") {
    assert.equal(reply.status, 200);
    assert.deepEqual(input, {});
    active.userCode = (await reply.clone().json()).userCode;
  }
  if (action === "poll" && reply.status === 202) {
    assert.deepEqual(Object.keys(input), ["deviceCode"]);
    const approval = await handlePairing("approve", request("/api/device/approve", active.cookie,
      {userCode: active.userCode}), env, store);
    assert.equal(approval.status, 200);
    active.approved = true;
    if (active.mode === "switch") await rename(join(playerDir, "01234567"), join(playerDir, "76543210"));
  }
  if (action === "poll" && reply.status === 200 && active.mode === "revoke") {
    const unlinked = await handlePairing("unlink", request("/api/device/unlink", active.cookie, {}), env, store);
    assert.equal(unlinked.status, 200);
  }
  return reply;
}
const server = createServer(async (incoming, outgoing) => {
  try {
    const response = await route(incoming);
    const data = Buffer.from(await response.arrayBuffer());
    outgoing.writeHead(response.status, {"Content-Type": "application/json", "Content-Length": data.length});
    outgoing.end(data);
  } catch (error) {
    serverFailure = error;
    outgoing.writeHead(400, {"Content-Length": 0}).end();
  }
});
async function launch(cookie, seconds, mode = "success") {
  active = {cookie, seconds, mode, approved: false, events: [], uploads: 0};
  writeGameTime(seconds);
  const childEnv = {...process.env, PS5STATS_ROOT: folder, PS5STATS_PLAYER_TEST_PORT: String(server.address().port),
    PS5STATS_PLAYER_ONCE: mode === "periodic" ? "0" : "1", PS5STATS_PLAYER_FAST_CLOCK: "1"};
  let exitCode = 0, output;
  try {
    const child = await run(binary, [], {env: childEnv, timeout: 45000});
    output = child.stdout + child.stderr;
  } catch (error) {
    if (error.killed || typeof error.code !== "number") throw error;
    exitCode = error.code;
    output = error.stdout + error.stderr;
  }
  if (serverFailure) throw serverFailure;
  assert.equal(exitCode === 0, mode === "success", "unexpected native session result for " + mode);
  assert.ok(!/psd2\.|[a-f0-9]{64}/.test(output), "a confidential device credential appeared in the application log");
  if (mode === "ambiguous") {
    assert.deepEqual(active.events, []);
  } else {
    assert.ok(output.includes(active.userCode.slice(0, 4) + " " + active.userCode.slice(4)), "the player could not see the pairing code");
    const events = ["start-200", "poll-202", "poll-200"];
    if (mode === "success") events.push("sync-200");
    if (mode === "revoke") events.push("sync-401");
    if (mode === "periodic") events.push("sync-200", "sync-200");
    assert.deepEqual(active.events, events);
  }
}
try {
  await Promise.all([mkdir(join(playerDir, "01234567"), {recursive: true}), mkdir(dbDir, {recursive: true})]);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const [a, b] = await Promise.all([register("PlayerActivityA"), register("PlayerActivityB")]);
  const ownerKey = "view/game/" + titleId + ".json";
  const ownerData = {titleId, name: "Private archive sentinel", playtimeSec: 883};
  await store.set(ownerKey, JSON.stringify(ownerData));
  const initial = {schema: "ps5stats.profile/1", capturedAt: new Date(Date.now() - 90000).toISOString(), profileName: "Player A",
    games: [{titleId, name: "Black Myth: Wukong", platform: "ps5", playtimeSec: 20, trophies: {supported: true, total: 1,
      list: [{id: 3, grade: "gold", name: "First victory", earned: true, earnedAt: "2025-01-02T12:30:00Z"}]}}]};
  assert.equal((await handleMemberProfile(request("/api/member/profile", a, initial), env, store)).status, 200);
  await launch(a, 36000);
  await launch(b, 7200);
  const [first, second] = await Promise.all([detail(a), detail(b)]);
  assert.equal(first.playtimeSec, 36000);
  assert.deepEqual(first.trophies.list.map(t => [t.id, t.name, t.grade, t.earned, t.earnedAt]),
    [[3, "First victory", "gold", true, "2025-01-02T12:30:00.000Z"]]);
  assert.equal(second.playtimeSec, 7200);
  assert.deepEqual(second.trophies.list, []);
  console.log("Player A: 36000 seconds, prior gold retained. Player B: 7200 seconds, independent trophy history.");

  await mkdir(join(playerDir, "00000001"));
  await launch(a, 39000, "ambiguous");
  await rm(join(playerDir, "00000001"), {recursive: true});
  await launch(a, 40000, "switch");
  await rename(join(playerDir, "76543210"), join(playerDir, "01234567"));
  await launch(b, 8000, "revoke");
  assert.equal((await detail(a)).playtimeSec, 36000);
  assert.equal((await detail(b)).playtimeSec, 7200);
  assert.deepEqual(await store.get(ownerKey, {type: "json"}), ownerData);
  assert.deepEqual((await readdir(folder)).sort(), ["system_data","user"]);
  console.log("Multiple local users, a player change during pairing, and a revoked binding did not publish any statistics.");

  // An explicit player config must also take the account-bound path.
  const cfgDir = join(folder, "data", "ps5stats");
  await mkdir(cfgDir, {recursive: true});
  await writeFile(join(cfgDir, "upload.json"), '{"mode":"player"}');
  await launch(a, 39000, "periodic");
  assert.equal((await detail(a)).playtimeSec, 39600);
  assert.equal((await detail(b)).playtimeSec, 7200);
  console.log("One pairing covered successive changes; unchanged reads did not upload, and a second local player stopped the session.");
} finally {
  clearTimeout(gameTimer);
  if (server.listening) await new Promise(resolve => server.close(resolve));
  await rm(folder, {recursive: true, force: true});
}
