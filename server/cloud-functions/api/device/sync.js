import { getEnv, privateJsonResponse } from "../../../lib/http.js";
import { getPs5Store } from "../../../lib/store.js";
import { handleDeviceSync } from "../../../lib/profileHandlers.js";

export async function onRequest(context) {
  try { return await handleDeviceSync(context.request, getEnv(context), getPs5Store()); }
  catch { return privateJsonResponse(503, {ok: false, error: "sync_unavailable"}); }
}
export const onRequestPost = onRequest;
