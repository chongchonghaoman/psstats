import test from "node:test";
import assert from "node:assert/strict";
import {readPairingCode, startPairScanner} from "../pair-scanner.js";

const origin = "https://ps.metrolabs.mobi";

test("readPairingCode accepts only exact same-origin pairing links", () => {
  assert.equal(readPairingCode(`${origin}/#/connect/ABCD2345`, origin), "ABCD2345");
  assert.equal(readPairingCode(`${origin}/#/connect/abcd2345`, origin), null);
  assert.equal(readPairingCode(`${origin}/#/connect/ABCIO345`, origin), null);
  assert.equal(readPairingCode(`${origin}:443/#/connect/ABCD2345`, origin), "ABCD2345");
  for (const value of [
    "ABCD2345", `${origin}/#/connect/ABCD2345?x=1`, `${origin}/#/connect/ABCD2345/`,
    `${origin}/other/#/connect/ABCD2345`, `https://evil.example/#/connect/ABCD2345`,
    `${origin}/#/connect/ABCD2345@evil.example`, `javascript:alert(1)`,
    `${origin}/#/connect/ABCD2345#extra`, `${origin}/?next=/#/connect/ABCD2345`
  ]) assert.equal(readPairingCode(value, origin), null, value);
});

test("readPairingCode rejects unsafe or malformed origins", () => {
  assert.equal(readPairingCode("https://ps.metrolabs.mobi/#/connect/ABCD2345", "javascript:alert(1)"), null);
  assert.equal(readPairingCode("https://ps.metrolabs.mobi/#/connect/ABCD2345", "https://ps.metrolabs.mobi/app"), "ABCD2345");
  assert.equal(readPairingCode("https://ps.metrolabs.mobi/#/connect/ABCD2345", origin), "ABCD2345");
});

test("scanner stop is synchronous and cleans up a permission that resolves later", async () => {
  const saved = {mediaDevices: globalThis.navigator?.mediaDevices, raf: globalThis.requestAnimationFrame, cancel: globalThis.cancelAnimationFrame, detector: globalThis.BarcodeDetector, location: globalThis.location};
  let resolvePermission;
  const tracks = [{stopped: false, stop() { this.stopped = true; }}];
  Object.defineProperty(globalThis, "navigator", {configurable: true, value: {mediaDevices: {getUserMedia: () => new Promise(resolve => { resolvePermission = resolve; })}}});
  globalThis.requestAnimationFrame = () => 9;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.BarcodeDetector = undefined;
  globalThis.location = {origin: "https://ps.metrolabs.mobi"};
  const video = {pause() {}, srcObject: null};
  try {
    const stop = startPairScanner(video, {});
    assert.equal(typeof stop, "function");
    stop();
    resolvePermission({getTracks: () => tracks});
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(tracks[0].stopped, true);
    assert.equal(video.srcObject, null);
  } finally {
    if (saved.mediaDevices) Object.defineProperty(globalThis, "navigator", {configurable: true, value: {mediaDevices: saved.mediaDevices}});
    else delete globalThis.navigator;
    if (saved.raf) globalThis.requestAnimationFrame = saved.raf; else delete globalThis.requestAnimationFrame;
    if (saved.cancel) globalThis.cancelAnimationFrame = saved.cancel; else delete globalThis.cancelAnimationFrame;
    if (saved.detector) globalThis.BarcodeDetector = saved.detector; else delete globalThis.BarcodeDetector;
    if (saved.location) globalThis.location = saved.location; else delete globalThis.location;
  }
});
