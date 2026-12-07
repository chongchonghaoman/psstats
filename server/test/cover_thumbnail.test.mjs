import test from "node:test";
import assert from "node:assert/strict";
import { PNG } from "pngjs";
import jpeg from "jpeg-js";
import { listThumbnail, readCoverImage } from "../lib/coverThumbnail.js";
import { makeFakeStore, putObjectInStore } from "./helpers.mjs";

function cover(alpha) {
  const width = 512, height = 256;
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    const x = (i / 4) % width, y = Math.floor(i / 4 / width);
    data[i] = (x * 13 + y * 31) % 253;
    data[i + 1] = (x ^ y) % 241;
    data[i + 2] = (x * y) % 257;
    data[i + 3] = alpha && x < 64 ? 0 : 255;
  }
  return PNG.sync.write({width, height, data});
}

test("large opaque list PNG becomes a smaller JPEG while detail retains original bytes", async () => {
  const store = makeFakeStore(), source = cover(false);
  const {h} = await putObjectInStore(store, source, {deflate:true});
  const [first, second] = await Promise.all([readCoverImage(store,h,true), readCoverImage(store,h,true)]);
  assert.strictEqual(first, second);
  assert.ok(first.length < source.length);
  const decoded = jpeg.decode(first);
  assert.deepEqual([decoded.width, decoded.height], [224,112]);
  assert.deepEqual(await readCoverImage(store,h,false), source);
});

test("transparent thumbnail preserves alpha and malformed or unsupported inputs pass through", () => {
  const source = cover(true);
  const thumbnail = PNG.sync.read(listThumbnail(source));
  assert.deepEqual([thumbnail.width,thumbnail.height], [224,112]);
  assert.equal(thumbnail.data[3], 0);
  assert.equal(thumbnail.data.at(-1), 255);
  const unsafe = Buffer.from(source);
  unsafe.writeUInt32BE(0x7fffffff,16);
  for (const input of [unsafe, source.subarray(0,25), Buffer.from("RIFF....WEBP")]) {
    assert.strictEqual(listThumbnail(input), input);
  }
});
