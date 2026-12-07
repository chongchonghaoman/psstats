import { isSameSiteSubmission, privateJsonResponse, readBodyWithLimit } from "./http.js";
import { getJson, resolveStore } from "./store.js";
import { authenticateViewRequest } from "./viewAuth.js";

const options = {cacheControl: "private, no-store"};
const memberId = /^[0-9a-f]{32}$/;
const key = id => `members/${id}/privacy.json`;

// Accepted friends may see a player's library and trophies unless the player turned sharing off.
export async function readSharing(store, id) {
  if (!memberId.test(id)) return false;
  const record = await getJson(store, key(id), null);
  return record?.shareWithFriends !== false;
}

export async function handleMemberPrivacy(request, env, source, now = Date.now) {
  if (!["GET", "POST"].includes(request.method)) return privateJsonResponse(405, {error: "method_not_allowed"}, {Allow: "GET, POST"});
  const auth = authenticateViewRequest(request, env, now);
  if (!auth.ok) return auth.response;
  if (!isSameSiteSubmission(request)) return privateJsonResponse(403, {error: "cross_origin"});
  const store = resolveStore(source);
  if (request.method === "GET") return privateJsonResponse(200, {shareWithFriends: await readSharing(store, auth.account.id)});
  if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get("content-type") || "")) return privateJsonResponse(415, {error: "json_required"});
  const raw = await readBodyWithLimit(request, 512);
  if (raw.error) return privateJsonResponse(raw.status, {error: raw.error});
  let data;
  try { data = JSON.parse(raw.buffer.toString("utf8")); } catch { return privateJsonResponse(400, {error: "bad_json"}); }
  if (typeof data?.shareWithFriends !== "boolean") return privateJsonResponse(400, {error: "invalid_request"});
  await store.set(key(auth.account.id), JSON.stringify({shareWithFriends: data.shareWithFriends}), options);
  return privateJsonResponse(200, {ok: true, shareWithFriends: data.shareWithFriends});
}
