import crypto from "node:crypto";

const HEADER_SIZE = 0x40;
const PAGE_DATA_SIZE = 0x400;
const PAGE_DIGEST_SIZE = 0x20;
const PAGE_STRIDE = PAGE_DATA_SIZE + PAGE_DIGEST_SIZE; // 0x420

const RTC_UNIX_EPOCH_US = 62135596800000000n;
const MIN_VALID_RTC_TICK = 50000000000000000n; // 5e16
const MAX_VALID_RTC_TICK = 70000000000000000n; // 7e16

const GRADE_NAMES = {
  1: "platinum",
  2: "gold",
  3: "silver",
  4: "bronze",
};

export function rtcTickToIso(tick) {
  if (typeof tick !== "bigint") {
    return null;
  }
  if (tick < MIN_VALID_RTC_TICK || tick > MAX_VALID_RTC_TICK) {
    return null;
  }
  const unixMs = Number((tick - RTC_UNIX_EPOCH_US) / 1000n);
  if (!Number.isFinite(unixMs)) {
    return null;
  }
  const d = new Date(unixMs);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function parseT2pd(buf) {
  const warnings = [];
  if (!Buffer.isBuffer(buf) || buf.length < HEADER_SIZE) {
    return {
      ok: false,
      warnings: ["t2pd: buffer too small"],
      trophies: new Map(),
      defs: new Map(),
    };
  }

  const magic = buf.subarray(0, 4).toString("ascii");
  if (magic !== "T2PD") {
    return {
      ok: false,
      warnings: [`t2pd: unexpected magic ${JSON.stringify(magic)}`],
      trophies: new Map(),
      defs: new Map(),
    };
  }

  const pageSize = buf.readUInt32BE(0x0c);
  if (pageSize !== PAGE_STRIDE) {
    return {
      ok: false,
      warnings: [`t2pd: unexpected page size 0x${pageSize.toString(16)}`],
      trophies: new Map(),
      defs: new Map(),
    };
  }

  const declaredPagesBig = buf.readBigUInt64BE(0x20);
  const declaredPages = declaredPagesBig > 1000000n ? -1 : Number(declaredPagesBig);
  const expectedSize = declaredPages >= 0 ? HEADER_SIZE + declaredPages * PAGE_STRIDE : -1;
  if (expectedSize !== buf.length) {
    warnings.push(`t2pd: file size ${buf.length} != expected ${expectedSize}`);
  }

  const availablePages = Math.floor((buf.length - HEADER_SIZE) / PAGE_STRIDE);
  const pageCount = declaredPages >= 0 ? Math.min(declaredPages, availablePages) : availablePages;
  if (pageCount <= 0) {
    warnings.push("t2pd: zero pages");
    return { ok: false, warnings, trophies: new Map(), defs: new Map() };
  }

  const dataSlices = new Array(pageCount);
  for (let p = 0; p < pageCount; p++) {
    const off = HEADER_SIZE + p * PAGE_STRIDE;
    const data = buf.subarray(off, off + PAGE_DATA_SIZE);
    const digest = buf.subarray(off + PAGE_DATA_SIZE, off + PAGE_STRIDE);
    const actualDigest = crypto.createHash("sha256").update(data).digest();
    if (!actualDigest.equals(digest)) {
      warnings.push(`t2pd: page ${p} digest mismatch`);
    }
    dataSlices[p] = data;
  }

  // Virtual stream = concatenation of all 0x400-byte page data areas
  const vbuf = Buffer.concat(dataSlices);
  if (vbuf.length < 0x30) {
    warnings.push("t2pd: virtual stream too short");
    return { ok: false, warnings, trophies: new Map(), defs: new Map() };
  }

  const innerMagic = vbuf.subarray(0, 4).toString("ascii");
  if (innerMagic !== "T2TD") {
    warnings.push(`t2pd: unexpected inner magic ${JSON.stringify(innerMagic)}`);
  }

  const dirCount = vbuf.readUInt32BE(0x08);
  const trophies = new Map();
  const defs = new Map();

  for (let e = 0; e < dirCount; e++) {
    const dirOff = 0x30 + e * 0x20;
    if (dirOff + 0x20 > vbuf.length) {
      warnings.push(`t2pd: directory entry ${e} out of bounds`);
      break;
    }
    const tag = vbuf.readUInt32BE(dirOff);
    const size = vbuf.readUInt32BE(dirOff + 0x04);
    const count = vbuf.readUInt32BE(dirOff + 0x0c);
    const offsetBig = vbuf.readBigUInt64BE(dirOff + 0x10);
    if (offsetBig > BigInt(vbuf.length)) {
      warnings.push(`t2pd: directory entry ${e} offset out of bounds`);
      continue;
    }
    const offset = Number(offsetBig);
    const stride = (0x10 + size + 15) & ~15;

    for (let i = 0; i < count; i++) {
      const recOff = offset + i * stride;
      if (recOff + 0x10 + size > vbuf.length) {
        warnings.push(`t2pd: record tag=0x${tag.toString(16)} idx=${i} out of bounds`);
        break;
      }
      const recTag = vbuf.readUInt32BE(recOff);
      const recSize = vbuf.readUInt32BE(recOff + 0x04);
      if (recTag !== tag || recSize !== size) {
        warnings.push(
          `t2pd: record header mismatch at 0x${recOff.toString(16)} (got tag=0x${recTag.toString(16)} size=${recSize}, expected tag=0x${tag.toString(16)} size=${size})`
        );
        continue;
      }
      const payload = vbuf.subarray(recOff + 0x10, recOff + 0x10 + size);

      if (tag === 0x800 && payload.length >= 0x20) {
        const trophyId = payload.readUInt32BE(0x00);
        const state = payload.readUInt32BE(0x04);
        const flags = payload.readUInt32BE(0x08);
        const ts1 = payload.readBigUInt64BE(0x10);
        const ts2 = payload.readBigUInt64BE(0x18);
        const earned = (state & 1) !== 0;
        const earnedAt = earned ? rtcTickToIso(ts1) || rtcTickToIso(ts2) : null;
        trophies.set(trophyId, {
          id: trophyId,
          earned,
          state,
          flags,
          earnedAt,
        });
      } else if (tag === 0x500 && payload.length >= 0x08) {
        const trophyId = payload.readUInt32BE(0x00);
        const gradeNum = payload.readUInt32BE(0x04);
        defs.set(trophyId, {
          id: trophyId,
          grade: GRADE_NAMES[gradeNum] || null,
          gradeNum,
        });
      }
    }
  }

  return {
    ok: true,
    warnings,
    trophies,
    defs,
  };
}
