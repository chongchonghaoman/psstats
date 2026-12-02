import { getEnv, isSameSiteSubmission, privateJsonResponse, readBodyWithLimit, resolveNowMs } from "../../../lib/http.js";
import { getPs5Store, resolveStore } from "../../../lib/store.js";
import { buildSessionCookie, checkAndRecordLoginFailure, createSessionToken, getViewAuthConfig, resolveRequestIp } from "../../../lib/viewAuth.js";
import { expectedGoogleNonce, googleChallenge, googleClientId, googleMember, verifyGoogleIdentity } from "../../../lib/googleIdentity.js";

const problem = (status, error) => privateJsonResponse(status, {ok: false, error});

export async function handleAuthGoogle(request, env, store, now = Date.now, clientIp = null, keys) {
  const method = request.method;
  if (method !== "GET" && method !== "POST") return privateJsonResponse(405, {ok: false, error: "method_not_allowed"}, {Allow: "GET, POST"});
  if (!isSameSiteSubmission(request)) return problem(403, "cross_origin");
  const clientId = googleClientId(env);
  const config = getViewAuthConfig(env);
  if (!config || !clientId) {
    return method === "GET" ? privateJsonResponse(200, {enabled: false}) : problem(503, "google_unavailable");
  }
  const nowMs = resolveNowMs(now);
  if (method === "GET") {
    const {nonce, expiresIn, cookie} = googleChallenge(request, config.secret, nowMs);
    return privateJsonResponse(200, {enabled: true, clientId, nonce, expiresIn}, {"Set-Cookie": cookie});
  }
  if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get("content-type") || "")) return problem(415, "json_required");
  const expected = expectedGoogleNonce(request, config.secret, nowMs);
  if (!expected) return problem(401, "google_expired");
  const body = await readBodyWithLimit(request, 16 * 1024);
  if (body.error) return problem(body.status, body.error);
  let input;
  try { input = JSON.parse(body.buffer.toString("utf8")); } catch { return problem(400, "bad_json"); }
  const db = resolveStore(store);
  const ip = resolveRequestIp(request, clientIp);
  if ((await checkAndRecordLoginFailure(db, ip, nowMs, "check", "google")).limited) return problem(429, "rate_limited");
  let identity;
  try { identity = await verifyGoogleIdentity(input?.credential, clientId, expected, nowMs, keys); }
  catch { return problem(503, "google_unavailable"); }
  if (!identity) {
    const attempt = await checkAndRecordLoginFailure(db, ip, nowMs, "fail", "google");
    return attempt.limited ? problem(429, "rate_limited") : problem(401, "google_expired");
  }
  const result = await googleMember(db, identity);
  await checkAndRecordLoginFailure(db, ip, nowMs, "clear", "google");
  // EdgeOne can coalesce repeated Set-Cookie headers. Use the next authenticated /me
  // response to expire the challenge, after the browser has accepted its session.
  return privateJsonResponse(result.created ? 201 : 200, {ok: true, ...result},
    {"Set-Cookie": buildSessionCookie(createSessionToken(config.secret, nowMs, result.account))});
}

export async function onRequest(context) {
  try { return await handleAuthGoogle(context.request, getEnv(context), getPs5Store, Date.now, context.clientIp); }
  catch { return problem(500, "internal_error"); }
}
