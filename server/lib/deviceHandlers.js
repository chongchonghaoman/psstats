import { approvePairing, createPairing, deviceStatus, pollPairing, unlinkDevice } from "./devicePairing.js";
import { getClientIp, getEnv, isSameSiteSubmission, privateJsonResponse, readBodyWithLimit } from "./http.js";
import { getPs5Store } from "./store.js";
import { authenticateViewRequest } from "./viewAuth.js";

export async function handlePairing(action, request, env, store, now = Date.now, clientIp = null) {
  const method = action === "status" ? "GET" : "POST";
  if (request.method !== method) return privateJsonResponse(405, {error: "method_not_allowed"}, {Allow: method});
  let account, body;
  if (["approve","unlink","status"].includes(action)) {
    const auth = authenticateViewRequest(request, env, now);
    if (!auth.ok) return auth.response;
    account = auth.account;
    if (account.kind !== "member") return privateJsonResponse(403, {error: "member_required"});
  }
  if (method === "POST") {
    if (!isSameSiteSubmission(request)) return privateJsonResponse(403, {error:"cross_origin"});
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return privateJsonResponse(415, {error: "json_required"});
    const content = await readBodyWithLimit(request, 2048);
    if (content.error) return privateJsonResponse(content.status, {error: content.error});
    try { body = JSON.parse(content.buffer.toString("utf8")); }
    catch { return privateJsonResponse(400, {error: "bad_json"}); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return privateJsonResponse(400, {error: "bad_json"});
  }
  let result;
  switch (action) {
    case "start": result = await createPairing(store, env, now, getClientIp(request, clientIp)); break;
    case "poll": result = await pollPairing(store, env, body.deviceCode, now); break;
    case "approve": result = await approvePairing(store, env, body.userCode, account, now); break;
    case "status": result = await deviceStatus(store, account.id, now); break;
    case "unlink": result = await unlinkDevice(store, account.id, now); break;
    default: return privateJsonResponse(404, {error: "not_found"});
  }
  const {status = 200, ...data} = result;
  return privateJsonResponse(status, data);
}
export function pairingRoute(action) {
  return async context => {
    try { return await handlePairing(action, context.request, getEnv(context), getPs5Store(), Date.now, context.clientIp); }
    catch { return privateJsonResponse(503, {ok: false, error: "pairing_unavailable"}); }
  };
}
