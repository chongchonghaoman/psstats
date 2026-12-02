import zlib from "node:zlib";
import { sha256Hex } from "./auth.js";
import { toArrayBuffer, toBuffer } from "./http.js";
import { getJson, getQuotaLimit, readUsage, setJson, writeUsage } from "./store.js";

export const MAX_OBJECT_BODY_BYTES = 5 * 1024 * 1024;
export const MAX_OBJECT_RAW_BYTES = 16 * 1024 * 1024;

export function decodeObjectBuffer(encodedBuf, encoding, expectedRawSize) {
  let rawBuf;
  if (encoding === "deflate") {
    try {
      rawBuf = zlib.inflateSync(encodedBuf, {
        maxOutputLength: Math.max(expectedRawSize + 1, 1024),
      });
    } catch {
      return { ok: false, error: "hash_mismatch" };
    }
  } else if (encoding === "identity") {
    rawBuf = encodedBuf;
  } else {
    return { ok: false, error: "invalid_encoding" };
  }

  if (rawBuf.byteLength !== expectedRawSize) {
    return { ok: false, error: "hash_mismatch" };
  }
  return { ok: true, rawBuf };
}

export async function storeContentObject(store, env, { hash, rawSize, encoding, encodedBuf, nowMs }) {
  const normalizedHash = hash.toLowerCase();
  const metaKey = `objmeta/${normalizedHash}.json`;
  const objKey = `obj/${normalizedHash}`;

  const decoded = decodeObjectBuffer(encodedBuf, encoding, rawSize);
  if (!decoded.ok) {
    return { ok: false, status: 400, error: decoded.error };
  }
  if (sha256Hex(decoded.rawBuf) !== normalizedHash) {
    return { ok: false, status: 400, error: "hash_mismatch" };
  }

  const existingMeta = await getJson(store, metaKey, null);
  if (existingMeta) {
    return {
      ok: true,
      status: 200,
      stored: false,
      existing: true,
      sha256: normalizedHash,
      raw: rawSize,
      bytes: existingMeta.stored ?? encodedBuf.byteLength,
    };
  }

  const usage = await readUsage(store);
  const limit = getQuotaLimit(env);
  if (usage.bytes + encodedBuf.byteLength > limit) {
    return {
      ok: false,
      status: 507,
      error: "quota_exceeded",
      quota: { used: usage.bytes, limit },
    };
  }

  await store.set(objKey, toArrayBuffer(encodedBuf));
  const meta = {
    enc: encoding,
    raw: rawSize,
    stored: encodedBuf.byteLength,
    at: new Date(nowMs).toISOString(),
  };
  await setJson(store, metaKey, meta);
  await writeUsage(store, {
    bytes: usage.bytes + encodedBuf.byteLength,
    objects: usage.objects + 1,
  });

  return {
    ok: true,
    status: 200,
    stored: true,
    existing: false,
    sha256: normalizedHash,
    raw: rawSize,
    bytes: encodedBuf.byteLength,
  };
}

export async function readObjectBytes(store, hash) {
  if (!hash || typeof hash !== "string") {
    return null;
  }
  const h = hash.toLowerCase();
  const [meta, rawVal] = await Promise.all([
    getJson(store, `objmeta/${h}.json`, null),
    store.get(`obj/${h}`, { type: "arrayBuffer" }),
  ]);
  if (rawVal === null || rawVal === undefined) {
    return null;
  }
  const encodedBuf = toBuffer(rawVal);
  if (!encodedBuf) {
    return null;
  }
  if (meta?.enc === "deflate") {
    try {
      const maxOut = Number.isFinite(meta.raw) ? Math.max(meta.raw + 1024, 1024) : MAX_OBJECT_RAW_BYTES;
      return zlib.inflateSync(encodedBuf, { maxOutputLength: maxOut });
    } catch {
      return null;
    }
  }
  return encodedBuf;
}

export async function readChunkedFile(store, fileEntry) {
  if (!fileEntry || !Array.isArray(fileEntry.chunks)) {
    return null;
  }
  const parts = [];
  for (const chunk of fileEntry.chunks) {
    const len = Number(chunk?.n) || 0;
    if (chunk?.z) {
      if (len < 0 || len > MAX_OBJECT_RAW_BYTES) {
        return null;
      }
      parts.push(Buffer.alloc(len, 0));
    } else if (chunk?.h) {
      const buf = await readObjectBytes(store, chunk.h);
      if (!buf) {
        return null;
      }
      parts.push(buf);
    }
  }
  return Buffer.concat(parts);
}
