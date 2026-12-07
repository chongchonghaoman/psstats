import { getEnv, privateJsonResponse } from "../../../lib/http.js";
import { readIdentity } from "../../../lib/memberIdentity.js";
import { getPs5Store, resolveStore } from "../../../lib/store.js";
import { authenticateViewRequest, buildGoogleChallengeCookie, GOOGLE_CHALLENGE_COOKIE, parseCookies } from "../../../lib/viewAuth.js";

let firstInvocation = true;

export async function handleAuthMe(request, env = {}, store, now = Date.now) {
  const start = performance.now();
  const instance = firstInvocation ? "first" : "reused";
  firstInvocation = false;
  function timed(response) {
    response.headers.set("Server-Timing", `handler;dur=${(performance.now() - start).toFixed(1)}, instance;desc="${instance}"`);
    return response;
  }
  const method = request?.method || "GET";
  if (method !== "GET") {
    return privateJsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "GET" });
  }

  const auth = authenticateViewRequest(request, env, now);
  if (!auth.ok) {
    return timed(auth.response);
  }

  const challenge = parseCookies(request.headers.get("Cookie"))[GOOGLE_CHALLENGE_COOKIE];
  try {
    // The startup check needs only the identity in the signed session. The
    // overview already reads current display fields alongside the game data.
    const sessionOnly = new URL(request.url).searchParams.get("session") === "1";
    const identity = sessionOnly ? {} : await readIdentity(resolveStore(store), auth.account.loginId);
    return timed(privateJsonResponse(200, {
      ok: true, exp: auth.session.exp, account: {...auth.account, ...identity},
    }, challenge ? {"Set-Cookie": buildGoogleChallengeCookie("", 0)} : {}));
  } catch {
    return timed(privateJsonResponse(503, {ok: false, error: "profile_unavailable"}));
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
