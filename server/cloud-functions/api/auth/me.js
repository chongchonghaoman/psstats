import { getEnv, privateJsonResponse } from "../../../lib/http.js";
import { readIdentity } from "../../../lib/memberIdentity.js";
import { getPs5Store, resolveStore } from "../../../lib/store.js";
import { authenticateViewRequest, buildGoogleChallengeCookie, GOOGLE_CHALLENGE_COOKIE, parseCookies } from "../../../lib/viewAuth.js";

export async function handleAuthMe(request, env = {}, store, now = Date.now) {
  const method = request?.method || "GET";
  if (method !== "GET") {
    return privateJsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "GET" });
  }

  const auth = authenticateViewRequest(request, env, now);
  if (!auth.ok) {
    return auth.response;
  }

  const challenge = parseCookies(request.headers.get("Cookie"))[GOOGLE_CHALLENGE_COOKIE];
  try {
    const identity = await readIdentity(resolveStore(store), auth.account.loginId);
    return privateJsonResponse(200, {
      ok: true, exp: auth.session.exp, account: {...auth.account, ...identity},
    }, challenge ? {"Set-Cookie": buildGoogleChallengeCookie("", 0)} : {});
  } catch {
    return privateJsonResponse(503, {ok: false, error: "profile_unavailable"});
  }
}

export async function onRequestGet(context) {
  return handleAuthMe(context.request, getEnv(context), getPs5Store, Date.now);
}

export async function onRequest(context) {
  if (context?.request?.method === "GET") {
    return onRequestGet(context);
  }
  return privateJsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "GET" });
}
