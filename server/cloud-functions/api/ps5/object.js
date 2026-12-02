import { verifyUploadBearer } from "../../../lib/auth.js";
import {
  getEnv,
  HEX64_RE,
  jsonResponse,
  logLine,
  parseStrictInt,
  readBodyWithLimit,
  resolveNowMs,
} from "../../../lib/http.js";
import {
  MAX_OBJECT_BODY_BYTES,
  MAX_OBJECT_RAW_BYTES,
  storeContentObject,
} from "../../../lib/objects.js";
import { getPs5Store, resolveStore } from "../../../lib/store.js";

export async function handleObjectUpload(request, env = {}, store, now = Date.now) {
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

  const hashHeader = request.headers.get("x-object-sha256");
  if (typeof hashHeader !== "string" || !HEX64_RE.test(hashHeader.trim())) {
    logLine(method, 400, 0, "-");
    return jsonResponse(400, { ok: false, error: "invalid_hash" });
  }
  const hash = hashHeader.trim().toLowerCase();

  const rawSizeHeader = request.headers.get("x-object-raw-size");
  const rawSize = parseStrictInt(rawSizeHeader ?? "");
  if (rawSize === null || rawSize < 0 || rawSize > MAX_OBJECT_RAW_BYTES) {
    logLine(method, 400, 0, "-");
    return jsonResponse(400, { ok: false, error: "invalid_raw_size" });
  }

  const encHeader = request.headers.get("x-object-encoding");
  const encoding = typeof encHeader === "string" ? encHeader.trim().toLowerCase() : "";
  if (encoding !== "deflate" && encoding !== "identity") {
    logLine(method, 400, 0, "-");
    return jsonResponse(400, { ok: false, error: "invalid_encoding" });
  }

  const bodyRes = await readBodyWithLimit(request, MAX_OBJECT_BODY_BYTES);
  if (bodyRes.error) {
    logLine(method, bodyRes.status, 0, "-");
    return jsonResponse(bodyRes.status, { ok: false, error: bodyRes.error });
  }

  const resolvedStore = resolveStore(store);
  const nowMs = resolveNowMs(now);
  const result = await storeContentObject(resolvedStore, env, {
    hash,
    rawSize,
    encoding,
    encodedBuf: bodyRes.buffer,
    nowMs,
  });

  if (!result.ok) {
    logLine(method, result.status, bodyRes.buffer.byteLength, `obj/${hash}`);
    const payload = { ok: false, error: result.error };
    if (result.quota) {
      payload.quota = result.quota;
    }
    return jsonResponse(result.status, payload);
  }

  logLine(method, 200, bodyRes.buffer.byteLength, `obj/${hash}`);
  return jsonResponse(200, {
    ok: true,
    stored: result.stored,
    existing: result.existing,
    sha256: result.sha256,
    raw: result.raw,
    bytes: result.bytes,
  });
}

export async function onRequestPost(context) {
  try {
    return await handleObjectUpload(context.request, getEnv(context), getPs5Store(), Date.now);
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
