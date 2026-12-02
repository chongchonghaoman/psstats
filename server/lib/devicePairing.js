import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { resolveNowMs } from "./http.js";
import { listKeys, setJson } from "./store.js";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const CODE_RE = /^[A-HJ-NP-Z2-9]{8}$/;
const memberId = /^[0-9a-f]{32}$/;
const TTL = 10 * 60000;
const YEAR = 365 * 86400000;
const problem = (status, error) => ({ok: false, status, error});
const get = (store, key) => store.get(key, {type: "json"});
const slotKey = code => "device/v2/slots/" + code.slice(0, 3);
const memberKey = id => "device/v2/bindings/" + id;
const claimsPrefix = challenge => "device/v2/approvals/" + challenge + "/";
function mac(env, domain, value) {
  const secret = env.PS5_DEVICE_SECRET || env.PS5_SESSION_SECRET;
  if (typeof secret !== "string" || secret.length < 32) throw new Error("Device authentication unavailable");
  return createHmac("sha256", secret).update("ps5stats/device/v2/" + domain + "\0" + value).digest("hex");
}
function shortCode(env, random) {
  const bytes = Buffer.from(mac(env, "user-code", random), "hex");
  return Array.from(bytes.subarray(0, 8), b => ALPHABET[b & 31]).join("");
}
async function identities(store, challenge) {
  const prefix = claimsPrefix(challenge);
  return (await listKeys(store, prefix)).map(key => key.slice(prefix.length)).filter(id => memberId.test(id));
}
async function clearExpiredClaims(store, slot) {
  if (!slot?.challenge) return;
  for (const id of await identities(store, slot.challenge)) {
    const binding = await get(store, memberKey(id));
    if (binding?.challenge !== slot.challenge) await store.delete(claimsPrefix(slot.challenge) + id);
  }
}
async function retirePrevious(store, id, binding, now) {
  if (binding && binding.approvalExpires <= now) {
    await store.delete(claimsPrefix(binding.challenge) + id);
  }
}
export async function consumePairingAttempt(store, env, scope, client, now, limit) {
  // Fixed buckets limit both anonymous writes and retained IP-related storage.
  const bucket = mac(env, "rate-" + scope, String(client || "unknown")).slice(0, 3);
  const key = `device/v2/rate/${scope}/${bucket}`;
  const prev = await get(store, key);
  const window = Math.floor(now / TTL);
  const count = prev?.window === window ? prev.count + 1 : 1;
  if (count > limit) return false;
  await setJson(store, key, {window, count});
  return true;
}

export async function createPairing(store, env, now = Date.now, ip = "unknown") {
  const time = resolveNowMs(now);
  if (!await consumePairingAttempt(store, env, "start", ip, time, 30)) return problem(429, "rate_limited");
  for (let attempt = 0; attempt < 5; attempt++) {
    const deviceCode = randomBytes(32).toString("hex");
    const userCode = shortCode(env, deviceCode);
    const key = slotKey(userCode);
    const prev = await get(store, key);
    if (prev?.expires > time) continue;
    const challenge = mac(env, "challenge", deviceCode);
    await clearExpiredClaims(store, prev);
    await setJson(store, key, {userCode, challenge, expires: time + TTL});
    if ((await get(store, key))?.challenge !== challenge) continue;
    return {ok: true, deviceCode, userCode, verificationUrl: "https://ps.metrolabs.mobi/#/connect/" + userCode,
      expiresIn: TTL / 1000, interval: 4};
  }
  return problem(503, "pairing_busy");
}

export async function approvePairing(store, env, code, account, now = Date.now) {
  const time = resolveNowMs(now);
  if (account?.kind !== "member" || !memberId.test(account.id)) return problem(403, "member_required");
  if (!await consumePairingAttempt(store, env, "approve", account.id, time, 16)) return problem(429, "rate_limited");
  if (!CODE_RE.test(code)) return problem(400, "invalid_or_expired_code");
  const slot = await get(store, slotKey(code));
  if (slot?.userCode !== code || slot.expires <= time) return problem(404, "invalid_or_expired_code");
  const id = account.id;
  const current = await get(store, memberKey(id));
  const claimants = await identities(store, slot.challenge);
  if (claimants.length) {
    if (claimants.length === 1 && claimants[0] === id && current?.challenge === slot.challenge) return {ok: true};
    return problem(409, "code_already_used");
  }
  const claimKey = claimsPrefix(slot.challenge) + id;
  await setJson(store, claimKey, {approvedAt: time});
  // Independent claims survive concurrent writes on a store without conditional puts.
  if ((await identities(store, slot.challenge)).length !== 1) return problem(409, "code_already_used");
  await setJson(store, memberKey(id), {challenge: slot.challenge, approvalExpires: slot.expires, pairedAt: time, expires: time + YEAR});
  await retirePrevious(store, id, current, time);
  return {ok: true};
}

function issuedToken(env, id, binding) {
  return "psd2." + id + "." + mac(env, "stats-upload", id + "." + binding.challenge);
}

export async function pollPairing(store, env, deviceCode, now = Date.now) {
  const time = resolveNowMs(now);
  if (typeof deviceCode !== "string" || !/^[a-f0-9]{64}$/.test(deviceCode)) return problem(400, "invalid_device_code");
  const code = shortCode(env, deviceCode);
  const slot = await get(store, slotKey(code));
  if (slot?.userCode !== code || slot.expires <= time || slot.challenge !== mac(env, "challenge", deviceCode)) return problem(404, "invalid_or_expired_code");
  const ids = await identities(store, slot.challenge);
  if (!ids.length) return problem(202, "pending");
  if (ids.length !== 1) return problem(409, "code_already_used");
  const binding = await get(store, memberKey(ids[0]));
  if (binding?.challenge !== slot.challenge || binding.expires <= time) return problem(409, "binding_inactive");
  return {ok: true, token: issuedToken(env, ids[0], binding)};
}

export async function deviceStatus(store, id, now = Date.now) {
  const binding = await get(store, memberKey(id));
  if (!binding || binding.expires <= resolveNowMs(now) || (await identities(store, binding.challenge)).length !== 1) return {linked: false};
  return {linked: true, pairedAt: new Date(binding.pairedAt).toISOString()};
}

export async function unlinkDevice(store, id, now = Date.now) {
  const binding = await get(store, memberKey(id));
  if (binding) {
    await store.delete(memberKey(id));
    await retirePrevious(store, id, binding, resolveNowMs(now));
  }
  return {ok: true};
}

export async function authenticateDevice(request, env, store, now = Date.now) {
  const match = /^Bearer (psd2\.([a-f0-9]{32})\.[a-f0-9]{64})$/.exec(request.headers.get("authorization") || "");
  if (!match) return problem(401, "unauthorized");
  const [, token, id] = match;
  const binding = await get(store, memberKey(id));
  if (!binding || binding.expires <= resolveNowMs(now) || !timingSafeEqual(Buffer.from(token), Buffer.from(issuedToken(env, id, binding)))) return problem(401, "binding_inactive");
  const ids = await identities(store, binding.challenge);
  if (ids.length !== 1 || ids[0] !== id) return problem(401, "binding_inactive");
  return {ok: true, account: {kind: "member", id}};
}
