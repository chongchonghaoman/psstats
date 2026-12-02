import { getEnv, isSameSiteSubmission, privateJsonResponse, readBodyWithLimit, resolveNowMs } from "../../../lib/http.js";
import { getPs5Store, resolveStore } from "../../../lib/store.js";
import { MAX_PASSWORD_LENGTH, newAccount, normalizeUsername, usernamePrefix } from "../../../lib/accounts.js";
import { listKeys } from "../../../lib/store.js";
import { buildSessionCookie, checkAndRecordLoginFailure, createSessionToken, getViewAuthConfig, resolveRequestIp } from "../../../lib/viewAuth.js";

const MAX_BODY = 16 * 1024;
export async function handleAuthRegister(request, env = {}, store, now = Date.now, clientIp = null) {
  if ((request?.method || "POST") !== "POST") return privateJsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "POST" });
  const config = getViewAuthConfig(env);
  if (!config) return privateJsonResponse(503, { ok: false, error: "auth_unavailable" });
  if (!isSameSiteSubmission(request)) return privateJsonResponse(403, {ok:false, error:"cross_origin"});
  const resolvedStore = resolveStore(store), nowMs = resolveNowMs(now), ip = resolveRequestIp(request, clientIp);
  const ct = request?.headers?.get("content-type") || "";
  if (!/^application\/json(?:\s*;|\s*$)/i.test(ct)) return privateJsonResponse(415, { ok: false, error: "json_required" });
  if ((await checkAndRecordLoginFailure(resolvedStore, ip, nowMs, "check", "register")).limited) return privateJsonResponse(429, { ok: false, error: "rate_limited" });
  const bodyRes = await readBodyWithLimit(request, MAX_BODY);
  if (bodyRes.error) return privateJsonResponse(bodyRes.status, { ok: false, error: bodyRes.error });
  let body; try { body = JSON.parse(bodyRes.buffer.toString("utf8")); } catch { return privateJsonResponse(400, { ok: false, error: "bad_json" }); }
  const username = normalizeUsername(body?.username), password = typeof body?.password === "string" ? body.password : "";
  if (!username) return privateJsonResponse(400, { ok: false, error: "invalid_username" });
  if (password.length < 8 || password.length > MAX_PASSWORD_LENGTH) return privateJsonResponse(400, { ok: false, error: "invalid_password" });
  const namePrefix = usernamePrefix(username);
  const existing = await listKeys(resolvedStore, namePrefix);
  if (existing.length) return privateJsonResponse(409, { ok: false, error: "username_taken" });
  const budget = await checkAndRecordLoginFailure(resolvedStore, ip, nowMs, "fail", "register");
  if (budget.limited) return privateJsonResponse(429, {ok: false, error:"rate_limited"});
  const account = newAccount(username, password);
  try {
    await resolvedStore.set(`accounts/public/login/${account.loginId}.json`, JSON.stringify(account));
    await resolvedStore.set(`${namePrefix}${account.loginId}.json`, JSON.stringify({ loginId: account.loginId }));
  } catch { return privateJsonResponse(500, { ok: false, error: "internal_error" }); }
  return privateJsonResponse(201, { ok: true, account: { kind: "member", id: account.id, username, loginId: account.loginId } }, { "Set-Cookie": buildSessionCookie(createSessionToken(config.secret, nowMs, { kind: "member", id: account.id, username, loginId: account.loginId })) });
}
export async function onRequestPost(context) { try { return await handleAuthRegister(context.request, getEnv(context), getPs5Store(), Date.now, context.clientIp || null); } catch { return privateJsonResponse(500, { ok: false, error: "internal_error" }); } }
export async function onRequest(context) { return context?.request?.method === "POST" ? onRequestPost(context) : privateJsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "POST" }); }
