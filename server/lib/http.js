export const BASE_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};

export const PRIVATE_JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "private, no-store",
};

export const HEX64_RE = /^[0-9a-fA-F]{64}$/;

// The function gateway rewrites request.url to an internal origin on production.
export function isSameSiteSubmission(request) {
  if (request.headers.get("sec-fetch-site") === "cross-site") return false;
  const origin = request.headers.get("origin");
  if (!origin || origin === "https://ps.metrolabs.mobi") return true;
  try { return origin === new URL(request.url).origin; } catch { return false; }
}

export function jsonResponse(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, ...extraHeaders },
  });
}

export function privateJsonResponse(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...PRIVATE_JSON_HEADERS, ...extraHeaders },
  });
}

export function getEnv(context) {
  return {
    ...(typeof process !== "undefined" && process.env ? process.env : {}),
    ...(context?.env || {}),
  };
}

export function resolveNowMs(now) {
  if (typeof now === "function") {
    return resolveNowMs(now());
  }
  if (now instanceof Date) {
    return now.getTime();
  }
  if (typeof now === "number" && Number.isFinite(now)) {
    return now < 1e12 ? now * 1000 : now;
  }
  return Date.now();
}

export function formatUtcStamp(nowMs) {
  const d = new Date(nowMs);
  const yyyy = String(d.getUTCFullYear()).padStart(4, "0");
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${yyyy}${mm}${dd}T${hh}${mi}${ss}Z`;
}

export function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

export function toBuffer(val) {
  if (Buffer.isBuffer(val)) {
    return val;
  }
  if (val instanceof ArrayBuffer) {
    return Buffer.from(val);
  }
  if (ArrayBuffer.isView(val)) {
    return Buffer.from(val.buffer, val.byteOffset, val.byteLength);
  }
  if (typeof val === "string") {
    return Buffer.from(val, "utf8");
  }
  return null;
}

export async function readBodyWithLimit(request, maxBytes) {
  const clHeader = request.headers.get("content-length");
  if (clHeader !== null) {
    const trimmed = clHeader.trim();
    if (!/^\d+$/.test(trimmed)) {
      return { error: "bad_content_length", status: 400 };
    }
    if (Number(trimmed) > maxBytes) {
      return { error: "payload_too_large", status: 413 };
    }
  }

  if (request.body && typeof request.body.getReader === "function") {
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            return { error: "payload_too_large", status: 413 };
          }
          chunks.push(Buffer.from(value));
        }
      }
    } catch {
      return { error: "bad_body", status: 400 };
    }
    return { buffer: Buffer.concat(chunks, total) };
  }

  const ab = await request.arrayBuffer();
  if (ab.byteLength > maxBytes) {
    return { error: "payload_too_large", status: 413 };
  }
  return { buffer: Buffer.from(ab) };
}

export function parseStrictInt(str) {
  if (typeof str !== "string" || !/^\d+$/.test(str.trim())) {
    return null;
  }
  const n = Number(str.trim());
  return Number.isSafeInteger(n) ? n : null;
}

export function sanitizeVersion(raw) {
  if (!raw) {
    return null;
  }
  const clean = String(raw).replace(/[\x00-\x1f\x7f]/g, "").trim();
  return clean ? clean.slice(0, 32) : null;
}

export function getClientIp(request, clientIp = null) {
  return clientIp || request?.headers?.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}

export function logLine(method, status, bytes, key) {
  console.log(`${method || "POST"} ${status} ${bytes} ${key || "-"}`);
}
