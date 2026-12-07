import { getEnv, privateJsonResponse } from "../../../lib/http.js";
import { getPs5Store } from "../../../lib/store.js";
import { handleFriendView } from "../../../lib/friendView.js";

export { handleFriendView };
export async function onRequest(context) {
  try { return await handleFriendView(context.request, getEnv(context), getPs5Store()); }
  catch { return privateJsonResponse(503, {ok: false, error: "friend_view_unavailable"}); }
}
export const onRequestGet = onRequest;
