import { PNG } from "pngjs";
import jpeg from "jpeg-js";
import { readObjectBytes } from "./objects.js";

const EDGE = 224;
const MAX_PIXELS = 2048 * 2048;
const CACHE_ENTRIES = 64;
const cacheByStore = new WeakMap();
const signature = Buffer.from("89504e470d0a1a0a", "hex");

function canResize(bytes) {
  if (bytes.length < 33 || bytes.length > 2 * 1024 * 1024 || !bytes.subarray(0, 8).equals(signature)) return false;
  if (bytes.readUInt32BE(8) !== 13 || bytes.toString("ascii", 12, 16) !== "IHDR") return false;
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!width || !height || Math.max(width, height) <= EDGE || width * height > MAX_PIXELS || bytes[28] !== 0) return false;
  // Keep animations intact. The decoder must only see the bounded, non-interlaced header checked above.
  for (let pos = 33; pos + 12 <= bytes.length;) {
    const type = bytes.toString("ascii", pos + 4, pos + 8);
    if (type === "IHDR" || type === "acTL") return false;
    pos += 12 + bytes.readUInt32BE(pos);
    if (pos > bytes.length) return false;
    if (type === "IEND") return pos === bytes.length;
  }
  return false;
}

export function listThumbnail(bytes) {
  if (!canResize(bytes)) return bytes;
  try {
    const source = PNG.sync.read(bytes);
    const scale = EDGE / Math.max(source.width, source.height);
    const width = Math.max(1, Math.round(source.width * scale));
    const height = Math.max(1, Math.round(source.height * scale));
    const data = Buffer.alloc(width * height * 4);
    let transparent = false;
    // Average the source pixels covered by each preview pixel, weighting colour by opacity.
    for (let y = 0; y < height; y++) {
      const top = Math.floor(y * source.height / height);
      const bottom = Math.floor((y + 1) * source.height / height);
      for (let x = 0; x < width; x++) {
        const left = Math.floor(x * source.width / width);
        const right = Math.floor((x + 1) * source.width / width);
        let r = 0, g = 0, b = 0, alpha = 0;
        for (let sy = top; sy < bottom; sy++) {
          for (let sx = left; sx < right; sx++) {
            const i = (sy * source.width + sx) * 4;
            const a = source.data[i + 3];
            r += source.data[i] * a;
            g += source.data[i + 1] * a;
            b += source.data[i + 2] * a;
            alpha += a;
          }
        }
        const out = (y * width + x) * 4;
        if (alpha) {
          data[out] = Math.round(r / alpha);
          data[out + 1] = Math.round(g / alpha);
          data[out + 2] = Math.round(b / alpha);
        }
        data[out + 3] = Math.round(alpha / ((right - left) * (bottom - top)));
        if (data[out + 3] !== 255) transparent = true;
      }
    }
    const bitmap = {width, height, data};
    const preview = transparent ? PNG.sync.write(bitmap) : jpeg.encode(bitmap, 78).data;
    return preview.length < bytes.length ? preview : bytes;
  } catch {
    // An older or unsupported cover can still be displayed through the original browser decoder.
    return bytes;
  }
}

// Both callers authorize the source hash before reaching this cache. No derivative is publicly addressable.
export async function readCoverImage(store, hash, thumbnail) {
  if (!thumbnail) return readObjectBytes(store, hash);
  let cache = cacheByStore.get(store);
  if (!cache) cacheByStore.set(store, cache = new Map());
  if (cache.has(hash)) {
    const existing = cache.get(hash);
    cache.delete(hash);
    cache.set(hash, existing);
    return existing;
  }
  const pending = readObjectBytes(store, hash).then(bytes => bytes && listThumbnail(bytes));
  cache.set(hash, pending);
  if (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value);
  try {
    const result = await pending;
    if ((!result || result.length > 192 * 1024) && cache.get(hash) === pending) cache.delete(hash);
    return result;
  } catch (error) {
    if (cache.get(hash) === pending) cache.delete(hash);
    throw error;
  }
}
