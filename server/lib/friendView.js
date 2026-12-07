import { findPlayer, memberAccount, playerNumber } from "./friendDirectory.js";
import { readPair } from "./friends.js";
import { HEX64_RE, isSameSiteSubmission, privateJsonResponse, resolveNowMs } from "./http.js";
import { accountStore, isMemberCoverAllowed } from "./memberStore.js";
import { readSharing } from "./memberPrivacy.js";
import { readCoverImage } from "./coverThumbnail.js";
import { resolveStore } from "./store.js";
import { attachTrophyMetadata } from "./trophies/catalog.js";
import { authenticateViewRequest } from "./viewAuth.js";
import { detectStrictImageType } from "./viewHandlers.js";

const TITLE_ID_RE = /^[A-Za-z0-9_-]{4,32}$/;
const fail = (status, error) => privateJsonResponse(status, {ok: false, error});

// Everything here is read-only and limited to accepted friends. The caller never
// learns the friend's member id, store keys, sessions or hidden trophy text.
async function authorize(request, env, source, now) {
  if (request.method !== "GET") return {response: privateJsonResponse(405, {ok: false, error: "method_not_allowed"}, {Allow: "GET"})};
  const auth = authenticateViewRequest(request, env, now);
  if (!auth.ok) return {response: auth.response};
  if (!isSameSiteSubmission(request)) return {response: fail(403, "cross_origin")};
  const params = new URL(request.url).searchParams;
  const target = (params.get("loginId") || "").toUpperCase();
  const me = auth.account.loginId;
  if (!playerNumber.test(target) || target === me) return {response: fail(400, "invalid_request")};
  const store = resolveStore(source);
  if ((await readPair(store, me, target)).state !== "friends") return {response: fail(403, "not_friends")};
  const player = await findPlayer(store, target);
  if (!player) return {response: fail(404, "player_not_found")};
  const friend = {loginId: player.loginId, username: player.username, displayName: player.displayName, ...(player.avatarHash && {avatarHash: player.avatarHash})};
  const member = await memberAccount(store, target);
  const shared = member ? await readSharing(store, member.id) : true;
  return {store, params, friend, member, shared, nowMs: resolveNowMs(now)};
}

function cleanTrophy(row) {
  const spoiler = row.hidden === true && row.earned !== true;
  const {name, detail, icon, iconUrl, ...rest} = row;
  return spoiler ? rest : row;
}

export async function handleFriendView(request, env, source, now = Date.now) {
  const ctx = await authorize(request, env, source, now);
  if (ctx.response) return ctx.response;
  const {store, params, friend, member, shared, nowMs} = ctx;
  if (!member) return privateJsonResponse(200, {ok: true, friend, empty: true});
  if (!shared) return privateJsonResponse(200, {ok: true, friend, private: true});
  const scoped = accountStore(store, member);
  const kind = params.get("kind") || "games";
  if (kind === "game") {
    const titleId = params.get("titleId") || "";
    if (!TITLE_ID_RE.test(titleId)) return fail(400, "invalid_title_id");
    const data = await scoped.get(`view/game/${titleId}.json`, {type: "json"});
    if (!data) return fail(404, "not_found");
    const detail = await attachTrophyMetadata(data, store, {now: nowMs, locale: params.get("lang")});
    const {sessions, dailyPlaytime, ...game} = detail;
    if (Array.isArray(game.trophies?.list)) game.trophies = {...game.trophies, list: game.trophies.list.map(cleanTrophy)};
    return privateJsonResponse(200, {ok: true, friend, game});
  }
  if (kind !== "games" && kind !== "summary") return fail(400, "invalid_request");
  const [games, summary] = await Promise.all([scoped.get("view/games.json", {type: "json"}), scoped.get("view/summary.json", {type: "json"})]);
  if (!games?.generatedAt) return privateJsonResponse(200, {ok: true, friend, empty: true});
  return privateJsonResponse(200, {
    ok: true, friend, generatedAt: games.generatedAt, totals: summary?.totals || null,
    ...(kind === "games" && {games: games.games || []}),
  });
}

// Cover art of an accepted friend. Only hashes in that friend's own cover map are served.
export async function handleFriendImg(request, env, source, now = Date.now) {
  const ctx = await authorize(request, env, source, now);
  if (ctx.response) return ctx.response;
  const {store, params, member, shared, nowMs} = ctx;
  const hash = params.get("hash") || "";
  if (!member || !shared || !HEX64_RE.test(hash)) return fail(404, "not_found");
  if (!await isMemberCoverAllowed(store, member, hash.toLowerCase(), nowMs)) return fail(404, "not_found");
  const bytes = await readCoverImage(store, hash.toLowerCase(), params.get("thumb") === "v1");
  if (!bytes) return fail(404, "not_found");
  return new Response(bytes, {status: 200, headers: {
    "Content-Type": detectStrictImageType(bytes) || "image/png", "Cache-Control": "private, no-store", "Vary": "Cookie",
  }});
}
