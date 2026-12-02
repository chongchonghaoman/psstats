import crypto from "node:crypto";
import { getClientIp, privateJsonResponse, resolveNowMs } from "./http.js";
import { getJson, setJson } from "./store.js";

export const COOKIE_NAME = "ps5s";
export const GOOGLE_CHALLENGE_COOKIE = "__Host-ps5google";
export const SESSION_MAX_AGE_SEC = 2592000; // 30 days
export const MIN_SECRET_LEN = 32;
export const FAIL_WINDOW_MS = 15 * 60 * 1000; // 15 min
export const MAX_FAIL_ATTEMPTS = 10; // >10 -> 429

export function getViewAuthConfig(env = {}) {
  const secret = typeof env?.PS5_SESSION_SECRET === "string" ? env.PS5_SESSION_SECRET : "";
  return secret.length >= MIN_SECRET_LEN ? { secret } : null;
}

export function parseScryptHash(str) {
  if (typeof str !== "string") return null;
  const parts = str.trim().split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return null;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || N < 1024 || N > 1048576 || (N & (N - 1)) !== 0) return null;
  if (!Number.isInteger(r) || r < 1 || r > 64) return null;
  if (!Number.isInteger(p) || p < 1 || p > 16) return null;
  const salt = Buffer.from(parts[4], "base64");
  const hash = Buffer.from(parts[5], "base64");
  if (salt.length < 8 || hash.length < 16) return null;
  return { N, r, p, salt, hash };
}

export function hashPasswordScrypt(password, { N = 16384, r = 8, p = 1 } = {}) {
  if (typeof password !== "string" || password.length === 0) {
    throw new Error("Password must be non-empty");
  }
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 32, {
    N,
    r,
    p,
    maxmem: 128 * 1024 * 1024,
  });
  return `scrypt$${N}$${r}$${p}$${salt.toString("base64")}$${derived.toString("base64")}`;
}

export function verifyScryptPassword(password, storedHash) {
  if (typeof password !== "string") return false;
  const parsed = parseScryptHash(storedHash);
  if (!parsed) return false;
  try {
    const derived = crypto.scryptSync(password, parsed.salt, parsed.hash.length, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
      maxmem: 128 * 1024 * 1024,
    });
    if (derived.length !== parsed.hash.length) return false;
    return crypto.timingSafeEqual(derived, parsed.hash);
  } catch {
    return false;
  }
}

function isMemberAccount(account) {
  return account?.kind === "member" && typeof account.id === "string" && /^[0-9a-f]{32}$/.test(account.id) &&
    typeof account.username === "string" && account.username.trim().length > 0 &&
    typeof account.loginId === "string" && /^[A-Z0-9]{16}$/.test(account.loginId);
}

export function createSessionToken(secret, nowMs, account) {
  if (!isMemberAccount(account)) throw new Error("invalid_member_account");
  const exp = Math.floor(nowMs / 1000) + SESSION_MAX_AGE_SEC;
  const payload = { exp, kind: "member", id: account.id, username: account.username, loginId: account.loginId };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payloadB64).digest("base64url");
  return `${payloadB64}.${sig}`;
}

export function verifySessionToken(token, secret, nowMs) {
  if (typeof token !== "string" || !token.includes(".")) return null;
  const dotIdx = token.indexOf(".");
  const payloadB64 = token.slice(0, dotIdx);
  const sigB64 = token.slice(dotIdx + 1);
  if (!payloadB64 || !sigB64 || sigB64.includes(".")) return null;

  const expectedSig = crypto.createHmac("sha256", secret).update(payloadB64).digest();
  let gotSig;
  try {
    gotSig = Buffer.from(sigB64, "base64url");
  } catch {
    return null;
  }
  if (gotSig.length !== expectedSig.length || !crypto.timingSafeEqual(gotSig, expectedSig)) {
    return null;
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const nowSec = Math.floor(nowMs / 1000);
  if (!isMemberAccount(payload) || Object.keys(payload).length !== 5 || !Number.isFinite(payload.exp) || payload.exp <= nowSec) {
    return null;
  }
  return payload;
}

export function parseCookies(headerValue) {
  const out = {};
  if (typeof headerValue !== "string" || !headerValue) return out;
  const pairs = headerValue.split(";");
  for (const part of pairs) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export function buildSessionCookie(token) {
  return `${COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE_SEC}`;
}

export function buildClearCookie() {
  return `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`;
}

export function buildGoogleChallengeCookie(value, lifetime) {
  return `${GOOGLE_CHALLENGE_COOKIE}=${value}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${lifetime}`;
}

export function sanitizeIpKey(ip) {
  const s = String(ip || "unknown").trim() || "unknown";
  return s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
}

export async function checkAndRecordLoginFailure(store, ip, nowMs, action, scope = "login") {
  const key = `auth/fail/${sanitizeIpKey(scope)}-${sanitizeIpKey(ip)}.json`;
  const record = await getJson(store, key, null);
  const attempts = Array.isArray(record?.attempts)
    ? record.attempts.filter((t) => typeof t === "number" && nowMs - t < FAIL_WINDOW_MS)
    : [];

  if (action === "check") {
    return { limited: attempts.length > MAX_FAIL_ATTEMPTS, count: attempts.length };
  }
  if (action === "clear") {
    if (record) {
      await store.delete(key);
    }
    return { limited: false, count: 0 };
  }
  if (action === "fail") {
    attempts.push(nowMs);
    await setJson(store, key, { attempts });
    return { limited: attempts.length > MAX_FAIL_ATTEMPTS, count: attempts.length };
  }
  return { limited: false, count: attempts.length };
}

export function authenticateViewRequest(request, env = {}, now = Date.now) {
  const token = parseCookies(request?.headers?.get("cookie") || "")[COOKIE_NAME];
  if (!token) return { ok: false, response: privateJsonResponse(401, { ok: false, error: "unauthorized" }) };
  const config = getViewAuthConfig(env);
  if (!config) {
    return {
      ok: false,
      response: privateJsonResponse(503, { ok: false, error: "auth_unavailable" }),
    };
  }
  const nowMs = resolveNowMs(now);
  const session = verifySessionToken(token, config.secret, nowMs);
  if (!session) {
    return {
      ok: false,
      response: privateJsonResponse(401, { ok: false, error: "unauthorized" }),
    };
  }
  const account = { kind: "member", id: session.id, username: session.username, loginId: session.loginId };
  return { ok: true, session, config, nowMs, account };
}

export function resolveRequestIp(request, clientIp = null) {
  return getClientIp(request, clientIp);
}
