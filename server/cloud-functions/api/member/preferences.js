import { getEnv, privateJsonResponse } from "../../../lib/http.js";
import { getPs5Store } from "../../../lib/store.js";
import { handleMemberPreferences } from "../../../lib/memberPreferences.js";

export { handleMemberPreferences };
export async function onRequest(context) {
  try { return await handleMemberPreferences(context.request, getEnv(context), getPs5Store()); }
  catch { return privateJsonResponse(503, { ok: false, error: "preferences_unavailable" }); }
}
export const onRequestGet = onRequest;
export const onRequestPost = onRequest;
