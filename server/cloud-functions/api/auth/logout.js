import { privateJsonResponse } from "../../../lib/http.js";
import { buildClearCookie } from "../../../lib/viewAuth.js";

export async function handleAuthLogout(request) {
  const method = request?.method || "POST";
  if (method !== "POST") {
    return privateJsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "POST" });
  }
  return privateJsonResponse(
    200,
    { ok: true },
    { "Set-Cookie": buildClearCookie() }
  );
}

export async function onRequestPost(context) {
  return handleAuthLogout(context?.request);
}

export async function onRequest(context) {
  if (context?.request?.method === "POST") {
    return onRequestPost(context);
  }
  return privateJsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "POST" });
}
