import { verifyUploadBearer } from "../../../../lib/auth.js";
import { getEnv, HEX64_RE, jsonResponse, logLine, readBodyWithLimit } from "../../../../lib/http.js";
import { getPs5Store, getQuotaLimit, hasKey, readUsage, resolveStore } from "../../../../lib/store.js";

const MAX_CHECK_BODY_BYTES = 1024 * 1024;
const MAX_HASHES = 500;
const CHECK_CONCURRENCY = 32;

export async function handleObjectsCheck(request, env = {}, store) {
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

  const bodyRes = await readBodyWithLimit(request, MAX_CHECK_BODY_BYTES);
  if (bodyRes.error) {
    logLine(method, bodyRes.status, 0, "-");
    return jsonResponse(bodyRes.status, { ok: false, error: bodyRes.error });
  }

  let parsed;
  try {
    parsed = JSON.parse(bodyRes.buffer.toString("utf8"));
  } catch {
    logLine(method, 400, bodyRes.buffer.byteLength, "-");
    return jsonResponse(400, { ok: false, error: "bad_json" });
  }

  if (!parsed || !Array.isArray(parsed.hashes)) {
    logLine(method, 400, bodyRes.buffer.byteLength, "-");
    return jsonResponse(400, { ok: false, error: "invalid_hashes" });
  }
  if (parsed.hashes.length > MAX_HASHES) {
    logLine(method, 400, bodyRes.buffer.byteLength, "-");
    return jsonResponse(400, { ok: false, error: "too_many_hashes" });
  }

  const normalized = [];
  const seen = new Set();
  for (const item of parsed.hashes) {
    if (typeof item !== "string" || !HEX64_RE.test(item)) {
      logLine(method, 400, bodyRes.buffer.byteLength, "-");
      return jsonResponse(400, { ok: false, error: "invalid_hash" });
    }
    const h = item.toLowerCase();
    if (!seen.has(h)) {
      seen.add(h);
      normalized.push(h);
    }
  }

  const resolvedStore = resolveStore(store);
  const missing = [];
  for (let i = 0; i < normalized.length; i += CHECK_CONCURRENCY) {
    const batch = normalized.slice(i, i + CHECK_CONCURRENCY);
    const existsFlags = await Promise.all(
      batch.map((h) => hasKey(resolvedStore, `objmeta/${h}.json`))
    );
    for (let j = 0; j < batch.length; j++) {
      if (!existsFlags[j]) {
        missing.push(batch[j]);
      }
    }
  }

  const usage = await readUsage(resolvedStore);
  const limit = getQuotaLimit(env);
  logLine(method, 200, bodyRes.buffer.byteLength, `check:${missing.length}/${normalized.length}`);
  return jsonResponse(200, {
    ok: true,
    missing,
    quota: {
      used: usage.bytes,
      limit,
    },
  });
}

export async function onRequestPost(context) {
  try {
    return await handleObjectsCheck(context.request, getEnv(context), getPs5Store());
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
