import { getEnv, privateJsonResponse } from "../../../lib/http.js";
import { accountStore, compactOverview } from "../../../lib/memberStore.js";
import { getPs5Store, resolveStore } from "../../../lib/store.js";
import { authenticateViewRequest } from "../../../lib/viewAuth.js";

// Retain only the projected list, never the underlying trophy/saves snapshot.
// A refresh without the explicit revision always reads the latest upload.
const handoffs = new WeakMap();
const handoffMs = 30_000;
export async function handleOverview(request, env, store, now = Date.now) {
  if (request.method !== "GET") return privateJsonResponse(405, {ok:false, error:"method_not_allowed"}, {Allow:"GET"});
  const auth = authenticateViewRequest(request, env, now);
  if (!auth.ok) return auth.response;
  const start = performance.now();
  const root = resolveStore(store);
  let entries = handoffs.get(root);
  if (!entries) handoffs.set(root, entries = new Map());
  const params = new URL(request.url).searchParams;
  const home = params.get("home") === "1";
  const hit = entries.get(auth.account.id);
  if (!home && hit && hit.expires > auth.nowMs && hit.full.revision === params.get("handoff")) {
    return privateJsonResponse(200, hit.full, {"Server-Timing": "handoff;desc=hit"});
  }
  const full = await accountStore(root,auth.account).get("view/overview.json");
  const result = home ? compactOverview(full) : full;
  if (!result.complete) {
    entries.delete(auth.account.id);
    if (entries.size >= 32) entries.delete(entries.keys().next().value);
    entries.set(auth.account.id,{full, expires:auth.nowMs + handoffMs});
  }
  // The first request after sign-in proves the browser accepted the new
  // cookie. Its verified identity and expiry can travel with the projection.
  const body = params.get("session") === "1" ? {
    session: {account:auth.account, exp:auth.session.exp}, overview:result
  } : result;
  return privateJsonResponse(200, body, {"Server-Timing": `projection;dur=${(performance.now() - start).toFixed(1)}`});
}

export async function onRequest(context) {
  try {
    return await handleOverview(context.request, getEnv(context), getPs5Store);
  } catch {
    return privateJsonResponse(500, {ok: false, error: "internal_error"});
  }
}

export const onRequestGet = onRequest;
