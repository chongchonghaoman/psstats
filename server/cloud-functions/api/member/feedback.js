import { getEnv, privateJsonResponse } from "../../../lib/http.js";
import { getPs5Store } from "../../../lib/store.js";
import { handleMemberFeedback } from "../../../lib/feedback.js";

export { handleMemberFeedback };
export async function onRequest(context) {
  try { return await handleMemberFeedback(context.request, getEnv(context), getPs5Store()); }
  catch { return privateJsonResponse(503, {ok: false, error: "feedback_unavailable"}); }
}
export const onRequestGet = onRequest;
export const onRequestPost = onRequest;
