import crypto from "node:crypto";
import zlib from "node:zlib";

export const TEST_TOKEN = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
export const FIXED_NOW_MS = Date.UTC(2026, 11, 1, 8, 30, 0);

export function makeFakeStore() {
  const data = new Map();
  return {
    data,
    async set(key, value) {
      if (value instanceof ArrayBuffer) {
        data.set(key, Buffer.from(value));
      } else if (ArrayBuffer.isView(value)) {
        data.set(key, Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      } else if (typeof value === "string") {
        data.set(key, Buffer.from(value, "utf8"));
      } else {
        throw new Error(`Unsupported value type for key ${key}`);
      }
    },
    async get(key, options = {}) {
      const buf = data.get(key);
      if (!buf) {
        return null;
      }
      if (options.type === "arrayBuffer") {
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      }
      if (options.type === "json") {
        return JSON.parse(buf.toString("utf8"));
      }
      return buf.toString("utf8");
    },
    async getMetadata(key) {
      const buf = data.get(key);
      if (!buf) {
        return null;
      }
      return {
        etag: crypto.createHash("md5").update(buf).digest("hex"),
      };
    },
    async delete(key) {
      data.delete(key);
    },
    async list(options = {}) {
      const prefix = options?.prefix || "";
      const blobs = [];
      for (const [key, buf] of data.entries()) {
        if (!prefix || key.startsWith(prefix)) {
          blobs.push({
            key,
            etag: crypto.createHash("md5").update(buf).digest("hex"),
          });
        }
      }
      blobs.sort((a, b) => a.key.localeCompare(b.key));
      return { blobs, directories: [] };
    },
  };
}

export function makeRequest(url, options = {}) {
  return new Request(url, options);
}

export function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export async function putObjectInStore(store, rawBuf, { deflate = false, nowMs = FIXED_NOW_MS } = {}) {
  const h = sha256(rawBuf);
  const encoded = deflate ? zlib.deflateSync(rawBuf, { level: 1 }) : rawBuf;
  await store.set(`obj/${h}`, encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength));
  await store.set(
    `objmeta/${h}.json`,
    JSON.stringify({
      enc: deflate ? "deflate" : "identity",
      raw: rawBuf.byteLength,
      stored: encoded.byteLength,
      at: new Date(nowMs).toISOString(),
    })
  );
  const usage = (await store.get("stats/usage.json", { type: "json" })) || { bytes: 0, objects: 0 };
  await store.set(
    "stats/usage.json",
    JSON.stringify({ bytes: usage.bytes + encoded.byteLength, objects: usage.objects + 1 })
  );
  return { h, n: rawBuf.byteLength, z: 0, stored: encoded.byteLength };
}

export function unixMsToRtcTick(unixMs) {
  return BigInt(Math.round(unixMs)) * 1000n + 62135596800000000n;
}

/**
 * Build a synthetic TRPTITLE.DAT (T2PD) buffer matching SPEC_v1 §3.2.
 * Supports placing records across page boundaries (0x400) and corrupting a digest.
 */
export function buildSyntheticT2pd({
  defs = [],
  trophies = [],
  straddlePageBoundary = false,
  corruptPageDigest = -1,
} = {}) {
  const defRecSize = 0x10;
  const defStride = 0x20;
  const tropRecSize = 0x20;
  const tropStride = 0x30;

  // Virtual layout:
  // 0x00..0x30: T2TD header (dirCount at 0x08)
  // 0x30..0x70: 2 directory entries (0x500 and 0x800), 0x20 each
  // If straddlePageBoundary, place 0x800 records starting at 0x3f0 so first record crosses 0x400.
  const defOffset = 0x80;
  const defTotal = defs.length * defStride;
  const tropOffset = straddlePageBoundary ? 0x3f0 : Math.max(0x100, defOffset + defTotal);
  const tropTotal = trophies.length * tropStride;
  const vSizeNeeded = tropOffset + tropTotal + 0x20;
  const pageCount = Math.max(1, Math.ceil(vSizeNeeded / 0x400));
  const vbuf = Buffer.alloc(pageCount * 0x400, 0);

  vbuf.write("T2TD", 0x00, "ascii");
  vbuf.writeUInt32BE(2, 0x08); // 2 dir entries

  // Dir entry 0: 0x500 defs
  vbuf.writeUInt32BE(0x500, 0x30);
  vbuf.writeUInt32BE(defRecSize, 0x34);
  vbuf.writeUInt32BE(1, 0x38);
  vbuf.writeUInt32BE(defs.length, 0x3c);
  vbuf.writeBigUInt64BE(BigInt(defOffset), 0x40);

  // Dir entry 1: 0x800 trophies
  vbuf.writeUInt32BE(0x800, 0x50);
  vbuf.writeUInt32BE(tropRecSize, 0x54);
  vbuf.writeUInt32BE(1, 0x58);
  vbuf.writeUInt32BE(trophies.length, 0x5c);
  vbuf.writeBigUInt64BE(BigInt(tropOffset), 0x60);

  for (let i = 0; i < defs.length; i++) {
    const off = defOffset + i * defStride;
    vbuf.writeUInt32BE(0x500, off);
    vbuf.writeUInt32BE(defRecSize, off + 0x04);
    vbuf.writeUInt32BE(defs[i].id, off + 0x10);
    vbuf.writeUInt32BE(defs[i].gradeNum, off + 0x14);
  }

  for (let i = 0; i < trophies.length; i++) {
    const off = tropOffset + i * tropStride;
    const t = trophies[i];
    vbuf.writeUInt32BE(0x800, off);
    vbuf.writeUInt32BE(tropRecSize, off + 0x04);
    vbuf.writeUInt32BE(t.id, off + 0x10);
    vbuf.writeUInt32BE(t.state ?? (t.earned ? 1 : 0), off + 0x14);
    vbuf.writeUInt32BE(t.flags ?? 0, off + 0x18);
    vbuf.writeBigUInt64BE(t.ts1 ?? 0n, off + 0x20);
    vbuf.writeBigUInt64BE(t.ts2 ?? 0n, off + 0x28);
  }

  const out = Buffer.alloc(0x40 + pageCount * 0x420, 0);
  out.write("T2PD", 0x00, "ascii");
  out.writeUInt32BE(0x420, 0x0c);
  out.writeBigUInt64BE(BigInt(pageCount), 0x20);

  for (let p = 0; p < pageCount; p++) {
    const data = vbuf.subarray(p * 0x400, (p + 1) * 0x400);
    const physOff = 0x40 + p * 0x420;
    data.copy(out, physOff);
    const digest = crypto.createHash("sha256").update(data).digest();
    if (p === corruptPageDigest) {
      digest[0] ^= 0xff;
    }
    digest.copy(out, physOff + 0x400);
  }

  return out;
}

/**
 * Build a synthetic PSF / param.sfo binary.
 */
export function buildSyntheticSfo(entries) {
  const keys = Object.keys(entries).sort();
  const keyBufs = [];
  const dataBufs = [];
  const indexMeta = [];
  let keyCursor = 0;
  let dataCursor = 0;

  for (const k of keys) {
    const kBytes = Buffer.from(`${k}\0`, "utf8");
    const val = entries[k];
    let fmt;
    let dBytes;
    if (typeof val === "number") {
      fmt = 0x0404;
      dBytes = Buffer.alloc(4);
      dBytes.writeUInt32LE(val >>> 0, 0);
    } else {
      fmt = 0x0204;
      dBytes = Buffer.from(`${String(val)}\0`, "utf8");
    }
    indexMeta.push({
      keyRel: keyCursor,
      fmt,
      len: dBytes.length,
      maxLen: dBytes.length,
      dataRel: dataCursor,
    });
    keyBufs.push(kBytes);
    dataBufs.push(dBytes);
    keyCursor += kBytes.length;
    dataCursor += dBytes.length;
  }

  const keyTableOffset = 0x14 + keys.length * 0x10;
  const padKeyLen = (4 - (keyCursor % 4)) % 4;
  const dataTableOffset = keyTableOffset + keyCursor + padKeyLen;
  const totalLen = dataTableOffset + dataCursor;
  const buf = Buffer.alloc(totalLen, 0);

  buf.write("\0PSF", 0x00, "ascii");
  buf.writeUInt32LE(0x00000101, 0x04);
  buf.writeUInt32LE(keyTableOffset, 0x08);
  buf.writeUInt32LE(dataTableOffset, 0x0c);
  buf.writeUInt32LE(keys.length, 0x10);

  for (let i = 0; i < indexMeta.length; i++) {
    const m = indexMeta[i];
    const off = 0x14 + i * 0x10;
    buf.writeUInt16LE(m.keyRel, off);
    buf.writeUInt16LE(m.fmt, off + 0x02);
    buf.writeUInt32LE(m.len, off + 0x04);
    buf.writeUInt32LE(m.maxLen, off + 0x08);
    buf.writeUInt32LE(m.dataRel, off + 0x0c);
  }

  Buffer.concat(keyBufs).copy(buf, keyTableOffset);
  Buffer.concat(dataBufs).copy(buf, dataTableOffset);
  return buf;
}
