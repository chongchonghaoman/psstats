import { randomBytes } from "node:crypto";
import { isSameSiteSubmission, privateJsonResponse, readBodyWithLimit, resolveNowMs } from "./http.js";
import { getJson, listKeys, resolveStore, setJson } from "./store.js";
import { authenticateViewRequest } from "./viewAuth.js";

export const categories = ["sync", "friends", "trophies", "account", "other"];
export const MAX_MESSAGE = 1000, MAX_CONTACT = 120;
const RATE_LIMIT = 5, RATE_WINDOW_MS = 3600000;
const fail = (status, error) => privateJsonResponse(status, {ok: false, error});
const idPattern = /^\d{13}-[a-f0-9]{8}$/;
const strip = value => value.normalize("NFC").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "").replace(/\r\n?/g, "\n").trim();

async function recent(store, me) {
  const prefix = `support/by-user/${me}/`;
  const ids = (await listKeys(store, prefix)).map(key => key.slice(prefix.length, -5)).filter(id => idPattern.test(id)).sort().slice(-20).reverse();
  const rows = await Promise.all(ids.map(id => getJson(store, `support/feedback/${id}.json`, null)));
  return rows.map((row, i) => row && {id: ids[i], category: row.category, message: row.message, at: row.at, status: row.status || "received"}).filter(Boolean);
}

export async function handleMemberFeedback(request, env, source, now = Date.now) {
  if (!["GET", "POST"].includes(request.method)) return privateJsonResponse(405, {error: "method_not_allowed"}, {Allow: "GET, POST"});
  const auth = authenticateViewRequest(request, env, now);
  if (!auth.ok) return auth.response;
  if (!isSameSiteSubmission(request)) return fail(403, "cross_origin");
  const store = resolveStore(source), me = auth.account.loginId, nowMs = resolveNowMs(now);
  if (request.method === "GET") return privateJsonResponse(200, {ok: true, items: await recent(store, me)});
  if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get("content-type") || "")) return fail(415, "json_required");
  const raw = await readBodyWithLimit(request, 8192);
  if (raw.error) return fail(raw.status, raw.error);
  let data;
  try { data = JSON.parse(raw.buffer.toString("utf8")); } catch { return fail(400, "bad_json"); }
  const message = typeof data?.message === "string" ? strip(data.message) : "";
  const contact = typeof data?.contact === "string" ? strip(data.contact).replace(/\n/g, " ") : "";
  if (!categories.includes(data?.category) || message.length < 5 || [...message].length > MAX_MESSAGE || [...contact].length > MAX_CONTACT) return fail(400, "invalid_feedback");
  const rateKey = `support/rate/${me}.json`;
  const record = await getJson(store, rateKey, null);
  const times = (Array.isArray(record?.times) ? record.times : []).filter(t => typeof t === "number" && nowMs - t < RATE_WINDOW_MS);
  if (times.length >= RATE_LIMIT) return fail(429, "rate_limited");
  await setJson(store, rateKey, {times: [...times, nowMs]});
  const id = String(nowMs).padStart(13, "0") + "-" + randomBytes(4).toString("hex");
  const options = {cacheControl: "private, no-store"};
  await store.set(`support/feedback/${id}.json`, JSON.stringify({loginId: me, username: auth.account.username, category: data.category, message, contact, at: new Date(nowMs).toISOString(), status: "received"}), options);
  await store.set(`support/by-user/${me}/${id}.json`, "1", options);
  return privateJsonResponse(200, {ok: true, id});
}
