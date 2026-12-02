import { getEnv, privateJsonResponse } from "../../../lib/http.js";
import { getPs5Store, resolveStore } from "../../../lib/store.js";
import { makeLibrary } from "../../../library.js";
import { attachTrophyMetadata } from "../../../lib/trophies/catalog.js";
import { authenticateViewRequest } from "../../../lib/viewAuth.js";
import { accountStore } from "../../../lib/memberStore.js";
import { buildActivity } from "../../../lib/activity.js";

export async function handleActivity(request, env = {}, store, now = Date.now) {
  if ((request?.method || "GET") !== "GET") return privateJsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "GET" });
  const nowMs = typeof now === "function" ? now() : Number(now) || Date.now();
  const auth = authenticateViewRequest(request, env, nowMs); if (!auth.ok) return auth.response;
  const root = resolveStore(store || getPs5Store());
  const locale = new URL(request.url).searchParams.get("lang");
  const base = accountStore(root, auth.account);
  const games = await base.get("view/games.json", {type:"json"});
  if (!games) return privateJsonResponse(200, { ok: true, empty: true, activity: buildActivity({ games: [] }, {}, { now: nowMs }) });
  const list = [...makeLibrary(games.games || []).byId.values()];
  const details = {};
  for (let i = 0; i < list.length; i += 5) {
    const batch = await Promise.all(list.slice(i, i + 5).map(async g => {
      const d = await base.get(`view/game/${g.titleId}.json`, {type: "json"});
      if (!d) return [g.titleId, null];
      const earned = d.trophies?.list?.filter(t => t.earned === true) || [];
      const detail = {...d, trophies: {...d.trophies, list: earned}};
      return [g.titleId, await attachTrophyMetadata(detail, root, {now: nowMs, cachedOnly: true, locale})];
    }));
    for (const [id, detail] of batch) if (detail) details[id] = detail;
  }
  return privateJsonResponse(200, { ok: true, empty: list.length === 0, activity: buildActivity(games, details, { now: nowMs }) });
}

export async function onRequestGet(context) { try { return await handleActivity(context.request, getEnv(context), getPs5Store(), Date.now); } catch { return privateJsonResponse(500, { ok: false, error: "internal_error" }); } }
export async function onRequest(context) { return context?.request?.method === "GET" ? onRequestGet(context) : privateJsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "GET" }); }
