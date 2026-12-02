/* Phone-side QR pairing scanner. The decoder is loaded only when needed. */
const CODE = /^[A-HJ-NP-Z2-9]{8}$/;

export function readPairingCode(value, origin) {
  if (typeof value !== "string" || typeof origin !== "string") return null;
  let base;
  try { base = new URL(origin); } catch { return null; }
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!["http:", "https:"].includes(url.protocol) || url.origin !== base.origin || url.username || url.password) return null;
  if (url.pathname !== "/" || url.search !== "" || url.hash.length < 1) return null;
  const match = url.hash.match(/^#\/connect\/([A-Z0-9]{8})$/);
  return match && CODE.test(match[1]) ? match[1] : null;
}

let decoderPromise;
function loadFallback() {
  return decoderPromise ??= import("./vendor/jsQR.js").then(() => {
    if (typeof globalThis.jsQR !== "function") throw new Error("decoder-unavailable");
    return globalThis.jsQR;
  }).catch(error => { decoderPromise = null; throw error; });
}

export function startPairScanner(video, {onCode, onError} = {}) {
  let stopped = false;
  let stream = null;
  let raf = 0;
  let detector;
  let canvas, context, lastInvalid;
  let lastScan = 0;
  const fail = code => { if (!stopped) onError?.(code); };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    stream?.getTracks().forEach(track => track.stop());
    stream = null;
    if (video) { video.pause?.(); video.srcObject = null; }
  };
  const found = value => {
    if (stopped) return;
    const code = readPairingCode(value, location.origin);
    if (code) { stop(); onCode?.(code); }
    else if (lastInvalid !== value) { lastInvalid = value; fail("invalid_qr"); }
  };
  const scan = async () => {
    if (stopped) return;
    const now = performance.now();
    if (now - lastScan < 180) { raf = requestAnimationFrame(scan); return; }
    lastScan = now;
    try {
      let results = [];
      if (detector) {
        try { results = await detector.detect(video); }
        catch { detector = null; }
      }
      if (!detector) {
        if (!video.videoWidth || !video.videoHeight) { raf = requestAnimationFrame(scan); return; }
        const scale = Math.min(1, 800 / Math.max(video.videoWidth,video.videoHeight));
        const width = Math.max(1, Math.round(video.videoWidth*scale)), height = Math.max(1, Math.round(video.videoHeight*scale));
        if (!canvas) { canvas = document.createElement("canvas"); context = canvas.getContext("2d", {willReadFrequently:true}); }
        if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
        const decode = await loadFallback();
        if (stopped) return;
        context.drawImage(video, 0, 0, width, height);
        const result = decode(context.getImageData(0, 0, width, height).data, width, height, {inversionAttempts:"dontInvert"});
        if (result) results = [result];
      }
      if (results[0]?.rawValue || results[0]?.data) found(results[0].rawValue || results[0].data);
    } catch {
      fail("camera_unavailable"); stop(); return;
    }
    if (!stopped) raf = requestAnimationFrame(scan);
  };
  (async () => {
    try {
      if (typeof BarcodeDetector !== "undefined") {
        try {
          if ((await BarcodeDetector.getSupportedFormats?.())?.includes("qr_code")) detector = new BarcodeDetector({formats:["qr_code"]});
        } catch { /* The bundled decoder can read QR codes without this API. */ }
      }
      if (stopped) return;
      stream = await navigator.mediaDevices.getUserMedia({video: {facingMode: {ideal: "environment"}}, audio: false});
      if (stopped) { stream.getTracks().forEach(track => track.stop()); return; }
      video.srcObject = stream;
      await video.play();
      if (!stopped) raf = requestAnimationFrame(scan);
    } catch (error) {
      if (stopped) return;
      fail(error?.name === "NotAllowedError" || error?.name === "SecurityError" ? "camera_denied" : "camera_unavailable");
      stop();
    }
  })();
  return stop;
}
