import { makeLibrary } from "../library.js";
import { isSameSiteSubmission, privateJsonResponse, readBodyWithLimit } from "./http.js";
import { resolveCoverHash } from "./memberProfile.js";
import { latestProfile, readMemberCovers } from "./memberStore.js";
import { getJson, resolveStore } from "./store.js";
import { authenticateViewRequest } from "./viewAuth.js";

const options = { cacheControl: "private, no-store" };
const memberIdRe = /^[0-9a-f]{32}$/;
const titleIdRe = /^[A-Z0-9_-]{4,32}$/;
const MAX_HIDDEN_TITLES = 500;
const key = id => `members/${id}/preferences.json`;

/** Validate and normalize a list of user-hidden PlayStation title IDs. */
export function normalizeHiddenTitles(list) {
  if (!Array.isArray(list) || list.length > MAX_HIDDEN_TITLES) return null;
  const set = new Set();
  for (const raw of list) {
    if (typeof raw !== "string") return null;
    const id = raw.trim().toUpperCase();
    if (!titleIdRe.test(id)) return null;
    set.add(id);
  }
  return [...set].sort();
}

/** Read a member's hidden title IDs from store without failing on missing records. */
export async function readHiddenTitles(store, id) {
  if (!memberIdRe.test(id)) return [];
  const record = await getJson(store, key(id), null);
  return normalizeHiddenTitles(record?.hiddenTitles) || [];
}

/** Persist a validated list of hidden title IDs for the authenticated member. */
export async function saveHiddenTitles(store, id, list) {
  const hiddenTitles = normalizeHiddenTitles(list);
  if (!hiddenTitles) return null;
  await store.set(key(id), JSON.stringify({ hiddenTitles }), options);
  return hiddenTitles;
}

/** Build the owner's full library catalog (including hidden titles) for visibility settings. */
export async function buildVisibilityCatalog(store, account) {
  const root = resolveStore(store);
  const [hiddenTitles, profile, covers] = await Promise.all([
    readHiddenTitles(root, account.id),
    latestProfile(root, account),
    readMemberCovers(root, account),
  ]);
  const hiddenSet = new Set(hiddenTitles);
  const lib = makeLibrary(profile?.games || []);
  const items = [...lib.byId.values()].map(g => ({
    titleId: g.titleId,
    name: g.name,
    platform: g.platform,
    playtimeSec: Math.max(0, Number(g.playtimeSec) || 0),
    lastPlayed: g.lastPlayed || null,
    npwr: g.npwr || null,
    trophyOnly: Boolean(g.trophyOnly),
    icon: resolveCoverHash(g, covers),
    hidden: hiddenSet.has(g.titleId.toUpperCase()),
  }));
  return { hiddenTitles, items };
}

export async function handleMemberPreferences(request, env, source, now = Date.now) {
  if (!["GET", "POST"].includes(request.method)) {
    return privateJsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "GET, POST" });
  }
  const auth = authenticateViewRequest(request, env, now);
  if (!auth.ok) return auth.response;
  if (!isSameSiteSubmission(request)) return privateJsonResponse(403, { ok: false, error: "cross_origin" });
  const root = resolveStore(source);

  if (request.method === "GET") {
    const catalog = await buildVisibilityCatalog(root, auth.account);
    return privateJsonResponse(200, { ok: true, ...catalog });
  }

  if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get("content-type") || "")) {
    return privateJsonResponse(415, { ok: false, error: "json_required" });
  }
  const raw = await readBodyWithLimit(request, 32 * 1024);
  if (raw.error) return privateJsonResponse(raw.status, { ok: false, error: raw.error });
  let data;
  try { data = JSON.parse(raw.buffer.toString("utf8")); }
  catch { return privateJsonResponse(400, { ok: false, error: "bad_json" }); }

  let nextList;
  if (Array.isArray(data?.hiddenTitles)) {
    nextList = normalizeHiddenTitles(data.hiddenTitles);
  } else if (typeof data?.titleId === "string" && typeof data?.visible === "boolean") {
    const id = data.titleId.trim().toUpperCase();
    if (!titleIdRe.test(id)) return privateJsonResponse(400, { ok: false, error: "invalid_request" });
    const current = new Set(await readHiddenTitles(root, auth.account.id));
    if (data.visible) current.delete(id);
    else current.add(id);
    if (current.size > MAX_HIDDEN_TITLES) return privateJsonResponse(400, { ok: false, error: "invalid_request" });
    nextList = [...current].sort();
  } else {
    return privateJsonResponse(400, { ok: false, error: "invalid_request" });
  }

  if (!nextList) return privateJsonResponse(400, { ok: false, error: "invalid_request" });
  await saveHiddenTitles(root, auth.account.id, nextList);
  return privateJsonResponse(200, { ok: true, hiddenTitles: nextList });
}
