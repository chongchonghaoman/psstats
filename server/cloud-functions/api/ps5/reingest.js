import { verifyUploadBearer } from "../../../lib/auth.js";
import { getEnv, jsonResponse, logLine, resolveNowMs } from "../../../lib/http.js";
import { runIngest } from "../../../lib/ingest/index.js";
import { getJson, getPs5Store, resolveStore } from "../../../lib/store.js";

export async function handleReingest(request, env = {}, store, now = Date.now) {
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

  const resolvedStore = resolveStore(store);
  const [metaPtr, savesPtr, fallbackPtr] = await Promise.all([
    getJson(resolvedStore, "latest/sync_meta.json", null),
    getJson(resolvedStore, "latest/sync_saves.json", null),
    getJson(resolvedStore, "latest/sync.json", null),
  ]);

  if (!metaPtr?.key && !savesPtr?.key && !fallbackPtr?.key) {
    logLine(method, 404, 0, "-");
    return jsonResponse(404, { ok: false, error: "no_sync_manifest" });
  }

  const nowMs = resolveNowMs(now);
  const ingestRes = await runIngest(resolvedStore, env, { nowMs });

  logLine(method, 200, 0, "reingest");
  return jsonResponse(200, {
    ok: true,
    ingest: {
      ok: ingestRes.ok,
      games: ingestRes.games,
      saves: ingestRes.saves,
      gc: ingestRes.gc,
      warnings: ingestRes.warnings,
    },
  });
}

export async function onRequestPost(context) {
  try {
    return await handleReingest(context.request, getEnv(context), getPs5Store(), Date.now);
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
