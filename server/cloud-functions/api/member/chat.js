import { getEnv, privateJsonResponse } from "../../../lib/http.js";
import { getPs5Store } from "../../../lib/store.js";
import { handleMemberChat } from "../../../lib/chat.js";

export { handleMemberChat };
export async function onRequest(context) {
  try { return await handleMemberChat(context.request, getEnv(context), getPs5Store()); }
  catch { return privateJsonResponse(503, {ok: false, error: "chat_unavailable"}); }
}
export const onRequestGet = onRequest;
export const onRequestPost = onRequest;
