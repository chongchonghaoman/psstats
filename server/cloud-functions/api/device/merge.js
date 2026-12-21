import { getEnv, privateJsonResponse } from "../../../lib/http.js";
import { getPs5Store } from "../../../lib/store.js";
import { handleDeviceMerge } from "../../../lib/deviceMerge.js";

export async function onRequest(context) {
  try { return await handleDeviceMerge(context.request, getEnv(context), getPs5Store(), Date.now, {enrichCatalog: true}); }
  catch { return privateJsonResponse(503, {ok:false,error:"merge_unavailable"}); }
}
export const onRequestPost = onRequest;
