import { createHash, createHmac, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, errors } from "jose";
import { normalizeUsername } from "./accounts.js";
import { indexGooglePlayer } from "./friendDirectory.js";
import { buildGoogleChallengeCookie, GOOGLE_CHALLENGE_COOKIE, parseCookies } from "./viewAuth.js";

const googleKeys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"), {timeoutDuration: 5000});
const issuers = ["https://accounts.google.com", "accounts.google.com"];
const challengeLifetime = 15 * 60;

export function googleClientId(env) {
  const id = env.GOOGLE_CLIENT_ID?.trim();
  return typeof id === "string" && /^\d+-[a-z0-9-]+\.apps\.googleusercontent\.com$/i.test(id) ? id : null;
}

function currentBinding(request, nowSeconds) {
  const raw = parseCookies(request.headers.get("Cookie"))[GOOGLE_CHALLENGE_COOKIE];
  const match = typeof raw === "string" && /^([0-9]{10})\.[\w-]{43}$/.exec(raw);
  if (!match) return null;
  const expiresAt = Number(match[1]);
  return expiresAt > nowSeconds && expiresAt <= nowSeconds + challengeLifetime ? {raw, expiresAt} : null;
}

function nonce(secret, raw) {
  return createHmac("sha256", secret).update("ps5stats/google/nonce\0" + raw).digest("base64url");
}

export function googleChallenge(request, secret, nowMs) {
  const now = Math.floor(nowMs / 1000);
  let binding = currentBinding(request, now);
  if (!binding || binding.expiresAt <= now + 60) {
    const expiresAt = now + challengeLifetime;
    binding = {raw: expiresAt + "." + randomBytes(32).toString("base64url"), expiresAt};
  }
  return {nonce: nonce(secret, binding.raw), expiresIn: binding.expiresAt - now,
    cookie: buildGoogleChallengeCookie(binding.raw, binding.expiresAt - now)};
}

export function expectedGoogleNonce(request, secret, nowMs) {
  const binding = currentBinding(request, Math.floor(nowMs / 1000));
  return binding ? nonce(secret, binding.raw) : null;
}

export async function verifyGoogleIdentity(credential, clientId, expectedNonce, nowMs, keys = googleKeys) {
  if (!expectedNonce || typeof credential !== "string" || !credential || credential.length > 16000) return null;
  try {
    const {payload} = await jwtVerify(credential, keys, {
      algorithms: ["RS256"], issuer: issuers, audience: clientId, currentDate: new Date(nowMs),
      clockTolerance: 5, maxTokenAge: challengeLifetime,
      requiredClaims: ["exp", "iat", "sub", "nonce"],
    });
    if (payload.aud !== clientId || (payload.azp !== undefined && payload.azp !== clientId) ||
        payload.nonce !== expectedNonce || typeof payload.sub !== "string" || !/^[\x21-\x7E]{1,255}$/.test(payload.sub)) return null;
    return {subject: payload.sub, name: normalizeUsername(payload.given_name) || normalizeUsername(payload.name)};
  } catch (error) {
    // A provider or certificate service outage is retryable. Invalid credentials are not.
    if (error instanceof errors.JOSEError && !["ERR_JWKS_TIMEOUT", "ERR_JWKS_INVALID", "ERR_JOSE_GENERIC"].includes(error.code)) return null;
    throw error;
  }
}

export async function googleMember(store, identity) {
  const hash = createHash("sha256").update("ps5stats/member/google\0" + identity.subject).digest();
  const key = "accounts/public/google/" + hash.toString("hex") + ".json";
  const existing = await store.get(key, {type: "json"});
  if (existing) {
    await indexGooglePlayer(store, existing).catch(()=>{});
    return {created: false, account: existing};
  }
  // The store cannot atomically claim a key. Parallel first sign-ins must select the same profile.
  // Password login IDs are hex. A leading G reserves a separate player-ID namespace.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const loginId = "G" + Array.from(hash.subarray(16, 31), byte => alphabet[byte & 31]).join("");
  const account = {kind: "member", id: hash.toString("hex", 0, 16), loginId,
    username: identity.name || "Player " + loginId.slice(-6)};
  await store.set(key, JSON.stringify(account));
  await indexGooglePlayer(store, account).catch(()=>{});
  return {created: true, account};
}
