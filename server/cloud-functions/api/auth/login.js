import { getEnv, isSameSiteSubmission, privateJsonResponse, readBodyWithLimit, resolveNowMs } from "../../../lib/http.js";
import { getPs5Store, listKeys, resolveStore } from "../../../lib/store.js";
import {
  buildSessionCookie,
  checkAndRecordLoginFailure,
  createSessionToken,
  getViewAuthConfig,
  resolveRequestIp,
} from "../../../lib/viewAuth.js";
import { getAccount, normalizeUsername, verifyAccount, usernamePrefix } from "../../../lib/accounts.js";

const MAX_LOGIN_BODY = 16 * 1024;

async function accountByName(store, username) {
  const prefix = usernamePrefix(username);
  const claims = await listKeys(store, prefix);
  if (claims.length !== 1) return null;
  // Registrations index the account number in the key. Verify the reverse
  // mapping on the actual account and retain compatibility with older rows.
  const match = /^([A-Z0-9]{16})\.json$/.exec(claims[0].slice(prefix.length));
  if (match) {
    const account = await getAccount(store, match[1]);
    if (typeof account?.username === "string" && usernamePrefix(account.username) === prefix) return account;
  }
  const claim = await store.get(claims[0], {type: "json"});
  return getAccount(store, claim?.loginId || "");
}

export async function handleAuthLogin(request, env = {}, store, now = Date.now, clientIp = null) {
  const method = request?.method || "POST";
  if (method !== "POST") {
    return privateJsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "POST" });
  }

  const config = getViewAuthConfig(env);
  if (!config) {
    return privateJsonResponse(503, { ok: false, error: "auth_unavailable" });
  }
  if (!isSameSiteSubmission(request)) return privateJsonResponse(403, {ok:false, error:"cross_origin"});

  const ct = request?.headers?.get("content-type") || "";
  if (!/^application\/json(?:\s*;|\s*$)/i.test(ct)) return privateJsonResponse(415, {ok:false, error:"json_required"});

  const bodyRes = await readBodyWithLimit(request, MAX_LOGIN_BODY);
  if (bodyRes.error) {
    return privateJsonResponse(bodyRes.status, { ok: false, error: bodyRes.error });
  }

  let body;
  try {
    body = JSON.parse(bodyRes.buffer.toString("utf8"));
  } catch {
    return privateJsonResponse(400, { ok: false, error: "bad_json" });
  }

  const identifiers = ["identity", "username", "loginId"].filter(key => Object.hasOwn(body || {}, key));
  if (identifiers.length > 1) return privateJsonResponse(400, { ok: false, error: "ambiguous_identity" });
  const field = identifiers[0];
  if (!field) return privateJsonResponse(401, { ok: false, error: "invalid_credentials" });
  const password = typeof body?.password === "string" ? body.password : "";
  const identity = normalizeUsername(body[field]);
  const resolvedStore = resolveStore(store);
  const nowMs = resolveNowMs(now);
  const ip = resolveRequestIp(request, clientIp);
  const preCheck = await checkAndRecordLoginFailure(resolvedStore, ip, nowMs, "check", "member");
  if (preCheck.limited) return privateJsonResponse(429, { ok: false, error: "rate_limited" });
  let account = null;
  const [byName, byNumber] = await Promise.all([
    identity && field !== "loginId" ? accountByName(resolvedStore, identity) : null,
    identity && field !== "username" && /^[A-Z0-9]{16}$/i.test(identity) ? getAccount(resolvedStore, identity) : null,
  ]);
  if (verifyAccount(byName, password)) account = byName;
  if (byNumber && byNumber.id !== account?.id && verifyAccount(byNumber, password)) {
    if (account) return privateJsonResponse(409, {ok:false, error:"choose_identity_kind"});
    account = byNumber;
  }
  if (!account) {
    const failRes = await checkAndRecordLoginFailure(resolvedStore, ip, nowMs, "fail", "member");
    if (failRes.limited) {
      return privateJsonResponse(429, { ok: false, error: "rate_limited" });
    }
    return privateJsonResponse(401, { ok: false, error: "invalid_credentials" });
  }

  // With a clean precheck there is nothing to clear. A concurrent failed
  // attempt after that check should count toward its own window.
  if (preCheck.count) await checkAndRecordLoginFailure(resolvedStore, ip, nowMs, "clear", "member");
  const member = { kind: "member", id: account.id, username: account.username, loginId: account.loginId };
  const token = createSessionToken(config.secret, nowMs, member);
  return privateJsonResponse(
    200,
    { ok: true, account: member },
    { "Set-Cookie": buildSessionCookie(token) }
  );
}

export async function onRequestPost(context) {
  try {
    return await handleAuthLogin(
      context.request,
      getEnv(context),
      getPs5Store,
      Date.now,
      context.clientIp || null
    );
  } catch {
    return privateJsonResponse(500, { ok: false, error: "internal_error" });
  }
}

export async function onRequest(context) {
  if (context?.request?.method === "POST") {
    return onRequestPost(context);
  }
  return privateJsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "POST" });
}
