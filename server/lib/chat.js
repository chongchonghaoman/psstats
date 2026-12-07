import { randomBytes } from "node:crypto";
import { findPlayer, playerNumber } from "./friendDirectory.js";
import { listFriends, readPair } from "./friends.js";
import { isSameSiteSubmission, privateJsonResponse, readBodyWithLimit, resolveNowMs } from "./http.js";
import { getJson, listKeys, resolveStore, setJson } from "./store.js";
import { authenticateViewRequest } from "./viewAuth.js";

export const MAX_TEXT = 500;
export const KEEP_MESSAGES = 200;
const PAGE = 50;
const RATE_LIMIT = 20, RATE_WINDOW_MS = 60000;
const fail = (status, error) => privateJsonResponse(status, {ok: false, error});
const pairPrefix = (a, b) => `social/chats/${[a, b].sort().join("_")}/`;
const readKey = (me, peer) => `social/chat-read/${me}/${peer}.json`;
const messageId = key => key.slice(key.lastIndexOf("/") + 1, -5);
const idPattern = /^\d{13}-[a-f0-9]{8}$/;
const blobOptions = {cacheControl: "private, no-store"};

export function cleanText(value) {
  if (typeof value !== "string") return null;
  const text = value.normalize("NFC").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").replace(/\r\n?/g, "\n").trim();
  return text && [...text].length <= MAX_TEXT ? text : null;
}

async function messageKeys(store, a, b) {
  return (await listKeys(store, pairPrefix(a, b))).filter(key => idPattern.test(messageId(key))).sort();
}
async function readMessages(store, keys) {
  const rows = await Promise.all(keys.map(key => getJson(store, key, null)));
  return rows.map((row, i) => row && {id: messageId(keys[i]), from: row.from, text: row.text, at: row.at}).filter(Boolean);
}
async function readCursor(store, me, peer) {
  const record = await getJson(store, readKey(me, peer), null);
  return idPattern.test(record?.upTo || "") ? record.upTo : "";
}

async function sendAllowed(store, me, nowMs) {
  const key = `social/chat-rate/${me}.json`;
  const record = await getJson(store, key, null);
  const times = (Array.isArray(record?.times) ? record.times : []).filter(t => typeof t === "number" && nowMs - t < RATE_WINDOW_MS);
  if (times.length >= RATE_LIMIT) return false;
  times.push(nowMs);
  await setJson(store, key, {times});
  return true;
}

async function conversations(store, me) {
  const groups = await listFriends(store, me);
  const rows = await Promise.all(groups.friends.map(async friend => {
    const [keys, upTo] = await Promise.all([messageKeys(store, me, friend.loginId), readCursor(store, me, friend.loginId)]);
    const last = keys.length ? (await readMessages(store, keys.slice(-1)))[0] || null : null;
    // Only the peer's messages after the read cursor count as unread.
    const unread = last ? Math.min(99, (await readMessages(store, keys.filter(key => messageId(key) > upTo).slice(-99))).filter(m => m.from !== me).length) : 0;
    return {friend, last, unread};
  }));
  rows.sort((a, b) => (b.last?.id || "").localeCompare(a.last?.id || "") || a.friend.displayName.localeCompare(b.friend.displayName));
  return {ok: true, unread: rows.reduce((sum, row) => sum + row.unread, 0), conversations: rows};
}

export async function handleMemberChat(request, env, source, now = Date.now) {
  if (!["GET", "POST"].includes(request.method)) return privateJsonResponse(405, {error: "method_not_allowed"}, {Allow: "GET, POST"});
  const auth = authenticateViewRequest(request, env, now);
  if (!auth.ok) return auth.response;
  if (!isSameSiteSubmission(request)) return fail(403, "cross_origin");
  const store = resolveStore(source), me = auth.account.loginId, nowMs = resolveNowMs(now);
  const friendsWith = async peer => playerNumber.test(peer) && peer !== me && (await readPair(store, me, peer)).state === "friends";
  if (request.method === "GET") {
    const params = new URL(request.url).searchParams, peer = (params.get("peer") || "").toUpperCase();
    if (!params.has("peer")) return privateJsonResponse(200, await conversations(store, me));
    if (!await friendsWith(peer)) return fail(403, "not_friends");
    const after = params.get("after") || "";
    if (after && !idPattern.test(after)) return fail(400, "invalid_request");
    const keys = await messageKeys(store, me, peer);
    const fresh = after ? keys.filter(key => messageId(key) > after).slice(0, 200) : keys.slice(-PAGE);
    const [messages, player, upTo, peerUpTo] = await Promise.all([readMessages(store, fresh), findPlayer(store, peer), readCursor(store, me, peer), readCursor(store, peer, me)]);
    return privateJsonResponse(200, {ok: true, messages, peerReadUpTo: peerUpTo, readUpTo: upTo,
      friend: player && {loginId: player.loginId, username: player.username, displayName: player.displayName, ...(player.avatarHash && {avatarHash: player.avatarHash})}});
  }
  if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get("content-type") || "")) return fail(415, "json_required");
  const raw = await readBodyWithLimit(request, 4096);
  if (raw.error) return fail(raw.status, raw.error);
  let data;
  try { data = JSON.parse(raw.buffer.toString("utf8")); } catch { return fail(400, "bad_json"); }
  const peer = typeof data?.peer === "string" ? data.peer.toUpperCase() : "";
  if (!await friendsWith(peer)) return fail(peer && playerNumber.test(peer) ? 403 : 400, peer && playerNumber.test(peer) ? "not_friends" : "invalid_request");
  if (data.read === true) {
    if (typeof data.upTo !== "string" || !idPattern.test(data.upTo)) return fail(400, "invalid_request");
    const current = await readCursor(store, me, peer);
    if (data.upTo > current) await setJson(store, readKey(me, peer), {upTo: data.upTo});
    return privateJsonResponse(200, {ok: true});
  }
  const text = cleanText(data.text);
  if (!text) return fail(400, "invalid_message");
  if (!await sendAllowed(store, me, nowMs)) return fail(429, "rate_limited");
  const id = String(nowMs).padStart(13, "0") + "-" + randomBytes(4).toString("hex");
  const message = {from: me, text, at: new Date(nowMs).toISOString()};
  await store.set(pairPrefix(me, peer) + id + ".json", JSON.stringify(message), blobOptions);
  // Best-effort retention: keep the newest KEEP_MESSAGES per conversation.
  const keys = await messageKeys(store, me, peer);
  await Promise.all(keys.slice(0, Math.max(0, keys.length - KEEP_MESSAGES)).map(key => store.delete(key).catch(() => {})));
  return privateJsonResponse(200, {ok: true, message: {id, ...message}});
}
