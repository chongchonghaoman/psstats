import { getEnv, privateJsonResponse } from "../../../lib/http.js";
import { getPs5Store } from "../../../lib/store.js";
import { handleMemberPrivacy } from "../../../lib/memberPrivacy.js";

export { handleMemberPrivacy };
export async function onRequest(context) {
  try { return await handleMemberPrivacy(context.request, getEnv(context), getPs5Store()); }
  catch { return privateJsonResponse(503, {ok: false, error: "privacy_unavailable"}); }
}
export const onRequestGet = onRequest;
export const onRequestPost = onRequest;
