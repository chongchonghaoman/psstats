import crypto from "node:crypto";
import { sha256Hex, verifyUploadBearer, verifyUploadHmac } from "../../../lib/auth.js";
import {
  formatUtcStamp,
  getClientIp,
  getEnv,
  jsonResponse,
  logLine,
  parseStrictInt,
  readBodyWithLimit,
  resolveNowMs,
  sanitizeVersion,
  toArrayBuffer,
  toBuffer,
} from "../../../lib/http.js";
import { runIngest } from "../../../lib/ingest/index.js";
import { getPs5Store, resolveStore } from "../../../lib/store.js";

const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MiB
const MAX_PARTS = 16;

const KIND_RE = /^[a-z0-9_-]{1,32}$/;
const UPLOAD_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

async function finalizeUpload(resolvedStore, env, { kind, fullBuf, objectId, resolvedIp, payloadVersion, parts, nowMs }) {
  const key = `${kind}/${objectId}.json`;
  const metaKey = `meta/${objectId}.json`;
  const latestKey = `latest/${kind}.json`;
  const sha256 = sha256Hex(fullBuf);
  const meta = {
    key,
    kind,
    bytes: fullBuf.byteLength,
    sha256,
    received_at: new Date(nowMs).toISOString(),
    client_ip: resolvedIp,
    payload_version: payloadVersion,
    parts,
  };

  await resolvedStore.set(key, toArrayBuffer(fullBuf));
  await resolvedStore.set(metaKey, JSON.stringify(meta));
  await resolvedStore.set(latestKey, JSON.stringify(meta));

  const responseBody = {
    ok: true,
    complete: true,
    key,
    bytes: fullBuf.byteLength,
    sha256,
  };

  if (kind === "sync") {
    const manifest = JSON.parse(fullBuf.toString("utf8"));
    const phase = manifest?.phase === "saves" ? "saves" : "meta";
    await resolvedStore.set(`latest/sync_${phase}.json`, JSON.stringify(meta));
    const ingestRes = await runIngest(resolvedStore, env, {
      [phase === "saves" ? "savesManifest" : "metaManifest"]: manifest,
      nowMs,
    });
    responseBody.ingest = {
      ok: ingestRes.ok,
      games: ingestRes.games,
      warnings: ingestRes.warnings,
    };
  }

  return { key, responseBody };
}

export async function handleUpload(request, env = {}, store, now = Date.now, clientIp = null) {
  const method = request?.method || "POST";
  if (method !== "POST") {
    logLine(method, 405, 0, "-");
    return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "POST" });
  }

  const auth = verifyUploadBearer(request, env);
  if (!auth.ok) {
    logLine(method, auth.status, 0, "-");
    return jsonResponse(auth.status, { ok: false, error: auth.error }, auth.headers || {});
  }

  const bodyRes = await readBodyWithLimit(request, MAX_BODY_BYTES);
  if (bodyRes.error) {
    logLine(method, bodyRes.status, 0, "-");
    return jsonResponse(bodyRes.status, { ok: false, error: bodyRes.error });
  }
  const rawBuf = bodyRes.buffer;

  const nowMs = resolveNowMs(now);
  const nowSec = Math.floor(nowMs / 1000);

  const hmacRes = verifyUploadHmac(request, env, auth.token, rawBuf, nowSec);
  if (!hmacRes.ok) {
    logLine(method, hmacRes.status, rawBuf.byteLength, "-");
    return jsonResponse(hmacRes.status, { ok: false, error: hmacRes.error }, hmacRes.headers || {});
  }

  const kindRaw = request.headers.get("x-ps5-kind");
  const kind = kindRaw === null ? "survey" : kindRaw.trim();
  if (!KIND_RE.test(kind)) {
    logLine(method, 400, rawBuf.byteLength, "-");
    return jsonResponse(400, { ok: false, error: "invalid_kind" });
  }

  const partsHeader = request.headers.get("x-ps5-parts");
  let parts = 1;
  if (partsHeader !== null) {
    const parsedParts = parseStrictInt(partsHeader);
    if (parsedParts === null || parsedParts < 1 || parsedParts > MAX_PARTS) {
      logLine(method, 400, rawBuf.byteLength, "-");
      return jsonResponse(400, { ok: false, error: "invalid_parts" });
    }
    parts = parsedParts;
  }

  const partHeader = request.headers.get("x-ps5-part");
  let part = 0;
  if (parts > 1) {
    const parsedPart = parseStrictInt(partHeader);
    if (parsedPart === null || parsedPart < 0 || parsedPart >= parts) {
      logLine(method, 400, rawBuf.byteLength, "-");
      return jsonResponse(400, { ok: false, error: "invalid_part" });
    }
    part = parsedPart;
  } else if (partHeader !== null) {
    const parsedPart = parseStrictInt(partHeader);
    if (parsedPart !== 0) {
      logLine(method, 400, rawBuf.byteLength, "-");
      return jsonResponse(400, { ok: false, error: "invalid_part" });
    }
  }

  const uploadIdHeader = request.headers.get("x-ps5-upload-id");
  let uploadId = null;
  if (uploadIdHeader !== null) {
    uploadId = uploadIdHeader.trim();
    if (!UPLOAD_ID_RE.test(uploadId)) {
      logLine(method, 400, rawBuf.byteLength, "-");
      return jsonResponse(400, { ok: false, error: "invalid_upload_id" });
    }
  } else if (parts > 1) {
    logLine(method, 400, rawBuf.byteLength, "-");
    return jsonResponse(400, { ok: false, error: "invalid_upload_id" });
  }

  const payloadVersion = sanitizeVersion(request.headers.get("x-ps5-version"));
  const resolvedIp = getClientIp(request, clientIp);
  const resolvedStore = resolveStore(store);

  if (parts === 1) {
    try {
      JSON.parse(rawBuf.toString("utf8"));
    } catch {
      logLine(method, 400, rawBuf.byteLength, "-");
      return jsonResponse(400, { ok: false, error: "bad_json" });
    }

    const stamp = formatUtcStamp(nowMs);
    const idSuffix = uploadId || crypto.randomBytes(4).toString("hex");
    const objectId = `${stamp}-${idSuffix}`;
    const { key, responseBody } = await finalizeUpload(resolvedStore, env, {
      kind,
      fullBuf: rawBuf,
      objectId,
      resolvedIp,
      payloadVersion,
      parts: 1,
      nowMs,
    });

    logLine(method, 200, rawBuf.byteLength, key);
    return jsonResponse(200, responseBody);
  }

  // Multi-part upload
  if (rawBuf.byteLength === 0) {
    logLine(method, 400, 0, "-");
    return jsonResponse(400, { ok: false, error: "bad_json" });
  }

  const partKey = `parts/${uploadId}/${part}.bin`;
  await resolvedStore.set(partKey, toArrayBuffer(rawBuf));

  const received = [];
  const partBuffers = new Array(parts);
  for (let i = 0; i < parts; i++) {
    if (i === part) {
      received.push(i);
      partBuffers[i] = rawBuf;
      continue;
    }
    const existing = await resolvedStore.get(`parts/${uploadId}/${i}.bin`, { type: "arrayBuffer" });
    if (existing !== null && existing !== undefined) {
      const buf = toBuffer(existing);
      if (buf !== null) {
        received.push(i);
        partBuffers[i] = buf;
      }
    }
  }

  if (received.length < parts) {
    logLine(method, 202, rawBuf.byteLength, partKey);
    return jsonResponse(202, {
      ok: true,
      complete: false,
      received,
    });
  }

  const fullBuf = Buffer.concat(partBuffers);
  try {
    JSON.parse(fullBuf.toString("utf8"));
  } catch {
    for (let i = 0; i < parts; i++) {
      await resolvedStore.delete(`parts/${uploadId}/${i}.bin`).catch(() => {});
    }
    logLine(method, 400, fullBuf.byteLength, "-");
    return jsonResponse(400, { ok: false, error: "bad_json" });
  }

  const stamp = formatUtcStamp(nowMs);
  const objectId = `${stamp}-${uploadId}`;
  const { key, responseBody } = await finalizeUpload(resolvedStore, env, {
    kind,
    fullBuf,
    objectId,
    resolvedIp,
    payloadVersion,
    parts,
    nowMs,
  });

  for (let i = 0; i < parts; i++) {
    await resolvedStore.delete(`parts/${uploadId}/${i}.bin`);
  }

  logLine(method, 200, fullBuf.byteLength, key);
  return jsonResponse(200, responseBody);
}

export async function onRequestPost(context) {
  try {
    const env = getEnv(context);
    const store = getPs5Store();
    return await handleUpload(
      context.request,
      env,
      store,
      Date.now,
      context.clientIp || null
    );
  } catch {
    console.log("POST 500 0 -");
    return jsonResponse(500, { ok: false, error: "internal_error" });
  }
}

export async function onRequest(context) {
  if (context?.request?.method === "POST") {
    return onRequestPost(context);
  }
  console.log(`${context?.request?.method || "UNKNOWN"} 405 0 -`);
  return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "POST" });
}
