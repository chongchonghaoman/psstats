import { getEnv, privateJsonResponse } from "../../../lib/http.js";
import { getPs5Store } from "../../../lib/store.js";
import { handleMemberProfile } from "../../../lib/profileHandlers.js";

export async function onRequest(context) {
  try { return await handleMemberProfile(context.request, getEnv(context), getPs5Store()); }
  catch { return privateJsonResponse(503, {ok: false, error: "profile_unavailable"}); }
}
export const onRequestGet = onRequest;
export const onRequestPost = onRequest;
