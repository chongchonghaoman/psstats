import { getEnv, HEX64_RE, privateJsonResponse } from "../../../lib/http.js";
import { PLAYER_NUMBER, readAvatar } from "../../../lib/memberIdentity.js";
import { getPs5Store, resolveStore } from "../../../lib/store.js";
import { authenticateViewRequest } from "../../../lib/viewAuth.js";

export async function handleMemberAvatar(request, env, source, now = Date.now) {
  if (request.method !== "GET") return privateJsonResponse(405, {error: "method_not_allowed"}, {Allow: "GET"});
  const auth = authenticateViewRequest(request, env, now);
  if (!auth.ok) return auth.response;
  const params = new URL(request.url).searchParams;
  const id = params.get("player") || "", hash = params.get("v") || "";
  if (!PLAYER_NUMBER.test(id) || !HEX64_RE.test(hash)) return privateJsonResponse(400, {error: "invalid_avatar"});
  try {
    const bytes = await readAvatar(resolveStore(source), id, hash);
    if (!bytes) return privateJsonResponse(404, {error: "not_found"});
    return new Response(bytes, {headers: {"Content-Type": "image/jpeg", "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff", Vary: "Cookie"}});
  } catch {
    return privateJsonResponse(503, {error: "profile_unavailable"});
  }
}

export const onRequest = context => handleMemberAvatar(context.request, getEnv(context), getPs5Store);
export const onRequestGet = onRequest;
