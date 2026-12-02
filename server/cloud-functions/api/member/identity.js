import { getEnv, isSameSiteSubmission, privateJsonResponse, readBodyWithLimit } from "../../../lib/http.js";
import { avatarBytes, displayNameValue, MAX_AVATAR_BYTES, saveIdentity } from "../../../lib/memberIdentity.js";
import { getPs5Store, resolveStore } from "../../../lib/store.js";
import { authenticateViewRequest } from "../../../lib/viewAuth.js";

const fail = (status, error) => privateJsonResponse(status, {ok: false, error});
const maxBody = Math.ceil(MAX_AVATAR_BYTES / 3) * 4 + 2048;

export async function handleMemberIdentity(request, env, source, now = Date.now) {
  if (request.method !== "POST") return privateJsonResponse(405, {error: "method_not_allowed"}, {Allow: "POST"});
  const auth = authenticateViewRequest(request, env, now);
  if (!auth.ok) return auth.response;
  if (!isSameSiteSubmission(request)) return fail(403, "cross_origin");
  if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get("content-type") || "")) return fail(415, "json_required");
  const raw = await readBodyWithLimit(request, maxBody);
  if (raw.error) return fail(raw.status, raw.error);
  let input;
  try { input = JSON.parse(raw.buffer.toString("utf8")); } catch { return fail(400, "bad_json"); }
  if (!input || typeof input.revision !== "string" || input.revision.length > 40 ||
      Object.keys(input).some(key => !["revision", "displayName", "avatar"].includes(key))) return fail(400, "invalid_edit");
  const changes = {revision: input.revision};
  if (Object.hasOwn(input, "displayName")) {
    changes.displayName = displayNameValue(input.displayName);
    if (!changes.displayName) return fail(400, "invalid_display_name");
  }
  if (Object.hasOwn(input, "avatar")) {
    changes.avatar = avatarBytes(input.avatar);
    if (!changes.avatar) return fail(400, "invalid_avatar");
  }
  try {
    const account = await saveIdentity(resolveStore(source), auth.account, changes);
    return account ? privateJsonResponse(200, {ok: true, account}) : fail(409, "profile_changed");
  } catch {
    return fail(503, "profile_unavailable");
  }
}

export const onRequest = context => handleMemberIdentity(context.request, getEnv(context), getPs5Store);
export const onRequestPost = onRequest;
