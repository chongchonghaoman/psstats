export function parseSfo(buf) {
  const warnings = [];
  if (!Buffer.isBuffer(buf) || buf.length < 0x14) {
    return { ok: false, entries: {}, warnings: ["sfo: buffer too small"] };
  }
  if (buf[0] !== 0x00 || buf[1] !== 0x50 || buf[2] !== 0x53 || buf[3] !== 0x46) {
    return { ok: false, entries: {}, warnings: ["sfo: bad PSF magic"] };
  }

  const keyTableOffset = buf.readUInt32LE(0x08);
  const dataTableOffset = buf.readUInt32LE(0x0c);
  const entryCount = buf.readUInt32LE(0x10);
  const entries = {};

  for (let i = 0; i < entryCount; i++) {
    const idxOff = 0x14 + i * 0x10;
    if (idxOff + 0x10 > buf.length) {
      warnings.push(`sfo: index ${i} out of bounds`);
      break;
    }
    const keyRel = buf.readUInt16LE(idxOff);
    const dataFmt = buf.readUInt16LE(idxOff + 0x02);
    const dataLen = buf.readUInt32LE(idxOff + 0x04);
    const dataRel = buf.readUInt32LE(idxOff + 0x0c);

    const keyStart = keyTableOffset + keyRel;
    if (keyStart >= buf.length) {
      warnings.push(`sfo: key ${i} out of bounds`);
      continue;
    }
    let keyEnd = keyStart;
    while (keyEnd < buf.length && buf[keyEnd] !== 0) {
      keyEnd++;
    }
    const key = buf.subarray(keyStart, keyEnd).toString("utf8");
    const valStart = dataTableOffset + dataRel;
    const valEnd = Math.min(buf.length, valStart + dataLen);
    if (valStart > buf.length) {
      warnings.push(`sfo: value for ${key} out of bounds`);
      continue;
    }

    if (dataFmt === 0x0404 && valEnd - valStart >= 4) {
      entries[key] = buf.readUInt32LE(valStart);
    } else {
      // 0x0204 (UTF-8 NUL terminated) or 0x0004 (UTF-8 special)
      let str = buf.subarray(valStart, valEnd).toString("utf8");
      const nulIdx = str.indexOf("\0");
      if (nulIdx !== -1) {
        str = str.slice(0, nulIdx);
      }
      entries[key] = str;
    }
  }

  return { ok: true, entries, warnings };
}
