import crypto from "node:crypto";
import { HEX64_RE, parseStrictInt } from "./http.js";

export const MIN_TOKEN_LEN = 32;
export const HMAC_SKEW_SEC = 600;

export function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function sha256Digest(str) {
  return crypto.createHash("sha256").update(str, "utf8").digest();
}

export function timingSafeEqualStr(a, b) {
  return crypto.timingSafeEqual(sha256Digest(String(a)), sha256Digest(String(b)));
}

export function verifyUploadBearer(request, env = {}) {
  const expectedToken = typeof env?.PS5_UPLOAD_TOKEN === "string" ? env.PS5_UPLOAD_TOKEN : "";
  if (expectedToken.length < MIN_TOKEN_LEN) {
    return { ok: false, status: 503, error: "server_not_configured" };
  }
  const authHeader = request.headers.get("authorization") || "";
  const bearerMatch = /^Bearer\s+([^\s]+)\s*$/.exec(authHeader);
  if (!bearerMatch || !timingSafeEqualStr(bearerMatch[1], expectedToken)) {
    return {
      ok: false,
      status: 401,
      error: "unauthorized",
      headers: { "WWW-Authenticate": "Bearer" },
    };
  }
  return { ok: true, token: expectedToken };
}

export function verifyUploadHmac(request, env = {}, expectedToken, rawBuf, nowSec) {
  const sigHeader = request.headers.get("x-ps5-signature");
  const requireHmac = env?.PS5_REQUIRE_HMAC === "1";
  if (sigHeader === null && !requireHmac) {
    return { ok: true };
  }
  const tsHeader = request.headers.get("x-ps5-timestamp");
  const tsSec = parseStrictInt(tsHeader);
  if (!sigHeader || tsSec === null || !HEX64_RE.test(sigHeader.trim())) {
    return {
      ok: false,
      status: 401,
      error: "unauthorized",
      headers: { "WWW-Authenticate": "Bearer" },
    };
  }
  if (Math.abs(nowSec - tsSec) > HMAC_SKEW_SEC) {
    return {
      ok: false,
      status: 401,
      error: "unauthorized",
      headers: { "WWW-Authenticate": "Bearer" },
    };
  }
  const hmacMsg = Buffer.concat([Buffer.from(`${tsHeader.trim()}\n`, "utf8"), rawBuf]);
  const expectedSig = crypto.createHmac("sha256", expectedToken).update(hmacMsg).digest();
  const gotSig = Buffer.from(sigHeader.trim().toLowerCase(), "hex");
  if (gotSig.length !== expectedSig.length || !crypto.timingSafeEqual(gotSig, expectedSig)) {
    return {
      ok: false,
      status: 401,
      error: "unauthorized",
      headers: { "WWW-Authenticate": "Bearer" },
    };
  }
  return { ok: true };
}
