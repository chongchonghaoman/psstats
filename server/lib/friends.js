import { findPlayer, findPlayers, indexGooglePlayer, playerNumber } from "./friendDirectory.js";
import { isSameSiteSubmission, privateJsonResponse, readBodyWithLimit, resolveNowMs } from "./http.js";
import { listKeys, resolveStore } from "./store.js";
import { authenticateViewRequest, checkAndRecordLoginFailure } from "./viewAuth.js";

const markerOptions = {cacheControl:"private, no-store"};
const fail = (status, error) => privateJsonResponse(status, {error});
const indexPrefix = id => "social/peers/" + id + "/";
const actions = new Set(["request","accept","decline","cancel","remove"]);
const pairPrefix = (one, two) => "social/pairs/" + [one,two].sort().join("_") + "/";

// Each round has immutable offer, acceptance and closure markers. A closure wins
// even if a delayed acceptance arrives after it. New invitations use a new round.
export async function readPair(store, me, peer) {
  const prefix = pairPrefix(me,peer);
  const keys = (await listKeys(store,prefix)).sort();
  const last = keys.at(-1);
  const round = last ? Number(last.slice(prefix.length,prefix.length+10)) : 0;
  const path = prefix + String(round).padStart(10,"0") + "/";
  const markers = new Set(keys.filter(key=>key.startsWith(path)).map(key=>key.slice(path.length)));
  const closed = markers.has("closed");
  const offers = [me,peer].sort().filter(id=>markers.has("offer-" + id));
  const accepted = offers.find(id=>markers.has("accept-" + id));
  const sender = accepted || offers[0];
  const state = !sender || closed ? "none" : accepted ? "friends" : sender === me ? "outgoing" : "incoming";
  const requestId = sender ? round + "." + sender : null;
  return {prefix,keys,round,path,closed,sender,state,requestId};
}

function relation(pair, me) {
  return {state:pair.state, requestId:pair.state === "none" ? (pair.round+1) + "." + me : pair.requestId};
}

export async function listFriends(store, me) {
  const prefix = indexPrefix(me);
  const ids = (await listKeys(store,prefix)).map(key=>key.slice(prefix.length)).filter(id=>playerNumber.test(id) && id !== me);
  const groups = {friends:[], incoming:[], outgoing:[]};
  for (let i=0; i<ids.length; i+=12) {
    const peers = await Promise.all(ids.slice(i,i+12).map(async id=>{
      const pair = await readPair(store,me,id);
      if (pair.state === "none") return null;
      const player = await findPlayer(store,id);
      return player && {player, pair};
    }));
    for (const item of peers) {
      if (item) groups[item.pair.state].push({...item.player,requestId:item.pair.requestId});
    }
  }
  for (const rows of Object.values(groups)) rows.sort((a,b)=>a.displayName.localeCompare(b.displayName) || a.loginId.localeCompare(b.loginId));
  return groups;
}

async function changeRelation(store, me, target, action, requestId, time) {
  const pair = await readPair(store,me,target);
  const mark = key => store.set(key,"1",markerOptions);
  const success = id => privateJsonResponse(200,{ok:true,requestId:id});
  const stale = () => fail(409,"relationship_changed");
  if (action === "request") {
    if (pair.state === "outgoing" && (!requestId || requestId === pair.requestId)) return success(pair.requestId);
    const next = pair.round+1, id = next + "." + me;
    if (pair.state !== "none" || (requestId && requestId !== id)) return stale();
    if ((await checkAndRecordLoginFailure(store,me,time,"check","friend-requests")).limited) return fail(429,"rate_limited");
    const limit = await checkAndRecordLoginFailure(store,me,time,"fail","friend-requests");
    if (limit.limited) return fail(429,"rate_limited");
    // Repairable indexes first, then publish the offer. A partial write cannot
    // expose a one-sided friendship or hide a committed request from its recipient.
    await Promise.all([mark(indexPrefix(me)+target),mark(indexPrefix(target)+me)]);
    await mark(pair.prefix + String(next).padStart(10,"0") + "/offer-" + me);
    // The new round supersedes every old marker. Late writes to an older round
    // remain inert. Compact only keys observed before committing this offer.
    await Promise.all(pair.keys.map(key=>store.delete(key).catch(()=>{})));
    return success(id);
  }
  if (!requestId || requestId !== pair.requestId) return stale();
  if (action === "accept") {
    if (pair.sender === me || pair.closed) return stale();
    if (pair.state === "friends") return success(requestId);
    if (pair.state !== "incoming") return stale();
    await mark(pair.path+"accept-"+pair.sender);
    return success(requestId);
  }
  const permitted = action === "cancel" ? pair.sender === me : action === "decline" ? pair.sender !== me : true;
  if (!permitted) return stale();
  if (pair.closed) return success(requestId);
  const expected = {cancel:"outgoing",decline:"incoming",remove:"friends"};
  if (pair.state !== expected[action]) return stale();
  await mark(pair.path+"closed");
  return success(requestId);
}

export async function handleMemberFriends(request, env, source, now=Date.now) {
  if (!["GET","POST"].includes(request.method)) return privateJsonResponse(405,{error:"method_not_allowed"},{Allow:"GET, POST"});
  const auth = authenticateViewRequest(request,env,now);
  if (!auth.ok) return auth.response;
  if (!isSameSiteSubmission(request)) return fail(403,"cross_origin");
  const store = resolveStore(source), me = auth.account.loginId;
  await indexGooglePlayer(store,auth.account);
  if (request.method === "GET") {
    const query = new URL(request.url).searchParams.get("q");
    if (query === null) return privateJsonResponse(200,await listFriends(store,me));
    const rows = await findPlayers(store,query,me);
    const players = await Promise.all(rows.map(async row=>({...row,...relation(await readPair(store,me,row.loginId),me)})));
    return privateJsonResponse(200,{players});
  }
  if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get("content-type") || "")) return fail(415,"json_required");
  const raw = await readBodyWithLimit(request,4096);
  if (raw.error) return fail(raw.status,raw.error);
  let data;
  try { data=JSON.parse(raw.buffer.toString("utf8")); } catch { return fail(400,"bad_json"); }
  const target = typeof data?.loginId === "string" ? data.loginId.toUpperCase() : "";
  if (!playerNumber.test(target) || target === me || !actions.has(data?.action) ||
      (data.requestId != null && (typeof data.requestId !== "string" || data.requestId.length > 40))) return fail(400,"invalid_request");
  if (!await findPlayer(store,target)) return fail(404,"player_not_found");
  return changeRelation(store,me,target,data.action,data.requestId,resolveNowMs(now));
}
