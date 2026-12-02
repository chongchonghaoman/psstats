import { getEnv, privateJsonResponse } from "../../../lib/http.js";
import { getPs5Store } from "../../../lib/store.js";
import { handleMemberFriends as friendsRequest } from "../../../lib/friends.js";

export async function handleMemberFriends(request, env, store, now = Date.now) {
  try {
    return await friendsRequest(request,env,store,now);
  } catch {
    return privateJsonResponse(503, {ok:false, error:"friends_unavailable"});
  }
}
export function onRequest(context) {
  return handleMemberFriends(context.request,getEnv(context),getPs5Store);
}
export const onRequestGet = onRequest;
export const onRequestPost = onRequest;
