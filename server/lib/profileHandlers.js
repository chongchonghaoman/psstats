import { mergeOlderDevice } from "./deviceMerge.js";
import { MAX_FIELD_REPORT_BYTES, saveTimeFields, timeFieldReport } from "./timeFields.js";
import { recordSyncedDiagnostics, saveDiagnostic, scanSummary } from "./deviceDiagnostics.js";
import { authenticateDevice } from "./devicePairing.js";
import { HEX64_RE, isSameSiteSubmission, privateJsonResponse, readBodyWithLimit, resolveNowMs } from "./http.js";
import { isValidGameId, MAX_PARTIAL_BYTES, MAX_PROFILE_BYTES, normalizePartial, normalizeProfile } from "./memberProfile.js";
import { latestProfile, mergeMemberCovers, readMemberCovers, savePartial, saveProfile } from "./memberStore.js";
import { readObjectBytes, storeContentObject } from "./objects.js";
import { hasKey, resolveStore } from "./store.js";
import { authenticateViewRequest } from "./viewAuth.js";
import { detectStrictImageType } from "./viewHandlers.js";

const fail = (code, error) => privateJsonResponse(code, {ok: false, error});
export const MAX_COVER_BYTES = 2 * 1024 * 1024;
const MAX_COVER_CHECK_ITEMS = 500;
const MAX_COVER_CHECK_BYTES = 128 * 1024;

async function capture(request, store, account, nowMs, deviceEnv = null) {
  const deviceUpload = deviceEnv !== null;
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return fail(415, "json_required");
  }
  const playtimeHeader = deviceUpload && request.headers.get("x-ps5stats-sync") === "playtime";
  const body = await readBodyWithLimit(request, playtimeHeader ? MAX_PARTIAL_BYTES : MAX_PROFILE_BYTES);
  if (body.error) return fail(body.status, body.error);
  let input, profile, playtime;
  try {
    input = JSON.parse(body.buffer.toString("utf8"));
    playtime = deviceUpload && input?.schema === "ps5stats.playtime/1";
    if (playtimeHeader && !playtime) return fail(400, "invalid_profile");
    if (playtime && body.buffer.byteLength > MAX_PARTIAL_BYTES) return fail(413, "body_too_large");
    if (deviceUpload && !playtime && Array.isArray(input?.games)) {
      for (const g of input.games) {
        if (typeof g?.name === "string" && g.name.length > 512) g.name = g.name.slice(0, 512);
        if (Array.isArray(g?.trophies?.list)) {
          for (const tr of g.trophies.list) {
            if (typeof tr?.name === "string" && tr.name.length > 512) tr.name = tr.name.slice(0, 512);
            if (typeof tr?.detail === "string" && tr.detail.length > 4096) tr.detail = tr.detail.slice(0, 4096);
          }
        }
      }
    }
    profile = playtime ? normalizePartial(input) : normalizeProfile(input);
  } catch {
    return fail(400, "invalid_profile");
  }
  if (deviceUpload && !profile.games.length) return fail(400, "invalid_profile");
  if (deviceUpload) {
    // Offline / jailbroken consoles often lack PSN NTP and carry stale, reset, or timezone-skewed clocks.
    const capturedMs = Date.parse(profile.capturedAt);
    if (!Number.isFinite(capturedMs) || capturedMs < Date.UTC(2020, 0, 1) ||
        capturedMs > nowMs + 60000 || nowMs - capturedMs > 300000) {
      profile.capturedAt = new Date(nowMs).toISOString();
    }
  }
  if (deviceUpload) {
    const merged = await mergeOlderDevice(request, deviceEnv, store, account, profile, playtime ? null : input, nowMs);
    if (merged) return merged;
  }
  const save = playtime ? savePartial : saveProfile;
  const result = await save(store, account, profile, nowMs);
  if (deviceUpload && !playtime && !result.error) {
    // A support-record error must not trigger a retry of a committed profile.
    try { await recordSyncedDiagnostics(store, account, input, profile, nowMs); }
    catch { console.warn("Device diagnostics unavailable after sync"); }
  }
  return result.error ? fail(result.status, result.error)
    : privateJsonResponse(200, {ok: true, capturedAt: result.capturedAt, games: result.games});
}

export async function handleMemberProfile(request, env, store, now = Date.now) {
  if (!["GET", "POST"].includes(request.method)) {
    return privateJsonResponse(405, {error: "method_not_allowed"}, {Allow: "GET, POST"});
  }
  const auth = authenticateViewRequest(request, env, now);
  if (!auth.ok) return auth.response;
  const root = resolveStore(store);
  if (request.method === "GET") {
    const profile = await latestProfile(root, auth.account);
    if (!profile) return fail(404, "no_profile");
    return privateJsonResponse(200, profile, {"Content-Disposition": 'attachment; filename="ps5-profile.json"'});
  }
  if (!isSameSiteSubmission(request)) return fail(403, "cross_origin");
  return capture(request, root, auth.account, auth.nowMs);
}

async function requireDevicePost(request, env, store, now) {
  if (request.method !== "POST") return {errorResponse: privateJsonResponse(405, {error: "method_not_allowed"}, {Allow: "POST"})};
  const root = resolveStore(store);
  const auth = await authenticateDevice(request, env, root, now);
  if (!auth.ok) return {errorResponse: fail(auth.status, auth.error)};
  return {root, account: auth.account};
}

export async function handleDeviceSync(request, env, store, now = Date.now) {
  const gate = await requireDevicePost(request, env, store, now);
  if (gate.errorResponse) return gate.errorResponse;
  return capture(request, gate.root, gate.account, resolveNowMs(now), env);
}

// Independent from the archive. No GET handler, account argument or title list.
export async function handleDeviceDiagnostics(request, env, store, now = Date.now) {
  const gate = await requireDevicePost(request, env, store, now);
  if (gate.errorResponse) return gate.errorResponse;
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return fail(415, "json_required");
  }
  const body = await readBodyWithLimit(request, MAX_FIELD_REPORT_BYTES);
  if (body.error) return fail(body.status, body.error);
  let input;
  try { input = JSON.parse(body.buffer.toString("utf8")); }
  catch { return fail(400, "invalid_diagnostics"); }
  if (input?.schema === "psstats.time-fields/1") {
    const report = timeFieldReport(input);
    if (!report) return fail(400, "invalid_diagnostics");
    await saveTimeFields(gate.root, gate.account, report, resolveNowMs(now));
    return privateJsonResponse(200, {ok: true});
  }
  if (body.buffer.length > 1024) return fail(413, "payload_too_large");
  const summary = scanSummary(input);
  if (!summary || (summary.library && !summary.unknown_times && !summary.activity_games)) {
    return fail(400, "invalid_diagnostics");
  }
  await saveDiagnostic(gate.root, gate.account, "held", summary, resolveNowMs(now));
  return privateJsonResponse(200, {ok: true});
}

/** Check which synced game covers already exist on server and link reusable image blobs. */
export async function handleDeviceCoverCheck(request, env, store, now = Date.now) {
  const gate = await requireDevicePost(request, env, store, now);
  if (gate.errorResponse) return gate.errorResponse;
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return fail(415, "json_required");
  }
  const body = await readBodyWithLimit(request, MAX_COVER_CHECK_BYTES);
  if (body.error) return fail(body.status, body.error);
  let parsed;
  try { parsed = JSON.parse(body.buffer.toString("utf8")); } catch { return fail(400, "invalid_covers"); }
  if (!parsed || !Array.isArray(parsed.covers) || parsed.covers.length > MAX_COVER_CHECK_ITEMS) {
    return fail(400, "invalid_covers");
  }
  const items = new Map();
  for (const row of parsed.covers) {
    const id = typeof row?.titleId === "string" ? row.titleId.trim().toUpperCase() : "";
    const hash = typeof row?.sha256 === "string" ? row.sha256.trim().toLowerCase() : "";
    if (!isValidGameId(id) || !HEX64_RE.test(hash)) return fail(400, "invalid_covers");
    items.set(id, hash);
  }
  const current = await readMemberCovers(gate.root, gate.account);
  const memberHashes = new Set(Object.values(current));
  const uniqueHashes = [...new Set(items.values())];
  const presentMap = new Map();
  for (let i = 0; i < uniqueHashes.length; i += 32) {
    const batch = uniqueHashes.slice(i, i + 32);
    const flags = await Promise.all(batch.map(async h => {
      if (!(await hasKey(gate.root, `objmeta/${h}.json`))) return false;
      if (memberHashes.has(h)) return true;
      const buf = await readObjectBytes(gate.root, h);
      return Boolean(buf && detectStrictImageType(buf));
    }));
    batch.forEach((h, idx) => presentMap.set(h, flags[idx]));
  }
  const linked = {};
  const missing = [];
  for (const [id, hash] of items) {
    if (presentMap.get(hash)) {
      if (current[id] !== hash) linked[id] = hash;
    } else {
      missing.push(id);
    }
  }
  if (Object.keys(linked).length) await mergeMemberCovers(gate.root, gate.account, linked);
  return privateJsonResponse(200, {ok: true, missing});
}

/** Receive and store an authenticated PS5 game cover icon for a paired member. */
export async function handleDeviceCoverUpload(request, env, store, now = Date.now) {
  const gate = await requireDevicePost(request, env, store, now);
  if (gate.errorResponse) return gate.errorResponse;
  const titleId = (request.headers.get("x-ps5stats-title-id") || "").trim().toUpperCase();
  if (!isValidGameId(titleId)) return fail(400, "invalid_title_id");
  const hash = (request.headers.get("x-object-sha256") || "").trim().toLowerCase();
  if (!HEX64_RE.test(hash)) return fail(400, "invalid_hash");
  const body = await readBodyWithLimit(request, MAX_COVER_BYTES);
  if (body.error) return fail(body.status, body.error);
  if (!detectStrictImageType(body.buffer)) return fail(415, "invalid_image");
  const result = await storeContentObject(gate.root, env, {
    hash,
    rawSize: body.buffer.byteLength,
    encoding: "identity",
    encodedBuf: body.buffer,
    nowMs: resolveNowMs(now),
  });
  if (!result.ok) return fail(result.status, result.error);
  await mergeMemberCovers(gate.root, gate.account, {[titleId]: hash});
  return privateJsonResponse(200, {ok: true, titleId, sha256: hash, bytes: result.bytes, existing: result.existing});
}
