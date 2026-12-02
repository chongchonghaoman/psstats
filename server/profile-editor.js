import {fmtNumber, t} from "./i18n.js?v=profile-1";
import {icon} from "./icons.js?v=psapp-5";

const SIZE = 256;
const SOURCE_LIMIT = 12 * 1024 * 1024;
const JPEG_LIMIT = 96 * 1024;
const normalize = text => text.normalize("NFC").trim();
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

async function readPhoto(file) {
  if (!file.size || file.size > SOURCE_LIMIT) throw new Error("invalid_image");
  const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const png = head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
  const jpeg = head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  const webp = String.fromCharCode(...head.slice(0, 4)) === "RIFF" && String.fromCharCode(...head.slice(8)) === "WEBP";
  if (!(jpeg || png || webp)) throw new Error("invalid_image");
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    if (!image.naturalWidth || !image.naturalHeight) throw new Error("invalid_image");
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function encodePhoto(canvas) {
  for (const quality of [0.88, 0.76, 0.62, 0.48]) {
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
    if (!blob || blob.type !== "image/jpeg") break;
    if (blob.size > JPEG_LIMIT) continue;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    }
    return btoa(binary);
  }
  throw new Error("invalid_image");
}

export function mountProfileEditor(container, {name, avatarMarkup, revision, draft, onSaved}) {
  container.innerHTML = `<form class="profile-editor" novalidate>
    <div class="editor-card">
      <section class="editor-photo-section" aria-labelledby="editor-photo-title">
        <div class="editor-photo-row">
          <div class="editor-face"><div data-current>${avatarMarkup}</div>
            <canvas data-crop width="${SIZE}" height="${SIZE}" tabindex="0" hidden
              aria-label="${t("profile.photo")}" aria-describedby="crop-hint"></canvas></div>
          <div class="editor-photo-info"><h2 id="editor-photo-title">${t("profile.photo")}</h2>
            <label class="editor-choose">${icon("compose", 15)}${t("profile.choose")}
              <input class="visually-hidden" type="file" accept="image/jpeg,image/png,image/webp" name="photo"></label>
            <p class="editor-hint">${t("profile.photoHint")}</p></div>
        </div>
        <div class="editor-crop-tools" data-tools hidden>
          <div class="editor-label-row"><label for="profile-zoom">${t("profile.zoom")}</label><output for="profile-zoom"></output></div>
          <input type="range" id="profile-zoom" min="1" max="3" value="1" step="0.01">
          <p id="crop-hint" class="editor-hint">${t("profile.cropHint")}</p>
        </div>
        <p class="editor-error" data-photo-error role="alert"></p>
      </section>
      <div class="editor-name-section">
        <div class="editor-label-row"><label for="profile-name">${t("profile.name")}</label><span data-count dir="ltr"></span></div>
        <input id="profile-name" name="displayName" dir="auto" autocomplete="nickname" aria-describedby="name-hint name-error">
        <p id="name-hint" class="editor-hint">${t("profile.nameHint")}</p>
        <p id="name-error" class="editor-error" role="alert"></p>
      </div>
    </div>
    <div class="editor-footer"><p class="editor-error" data-status role="status"></p><div class="editor-actions">
      <a href="#/profile" class="editor-cancel">${t("ui.cancel")}</a>
      <button type="submit" class="editor-save">${t("profile.save")}</button></div></div>
  </form>`;
  const form = container.querySelector("form");
  const field = form.elements.displayName, picker = form.elements.photo;
  const canvas = form.querySelector("canvas"), zoom = form.querySelector("#profile-zoom");
  const context = canvas.getContext("2d", {alpha: false});
  const save = form.querySelector("[type=submit]"), status = form.querySelector("[data-status]");
  const nameError = form.querySelector("#name-error"), photoError = form.querySelector("[data-photo-error]");
  const abort = new AbortController(), listeners = {signal: abort.signal};
  const original = normalize(name);
  field.value = draft?.name ?? name;
  let image = draft?.image || null, pointer = null, selection = 0, decoding = false, saving = false;
  let centerX = draft?.centerX || 0, centerY = draft?.centerY || 0;

  function updateForm() {
    const value = normalize(field.value);
    form.querySelector("[data-count]").textContent = fmtNumber([...value].length) + " / " + fmtNumber(32);
    save.disabled = saving || decoding || (!image && value === original);
    field.disabled = picker.disabled = zoom.disabled = saving;
    save.textContent = t(saving ? "profile.saving" : "profile.save");
  }
  function showSelection() {
    form.querySelector("[data-current]").hidden = !!image;
    form.querySelector("[data-tools]").hidden = !image;
    canvas.hidden = !image;
    form.classList.toggle("has-crop", !!image);
  }
  const cropSide = () => Math.min(image.naturalWidth, image.naturalHeight) / Number(zoom.value);
  function draw() {
    const side = cropSide(), half = side / 2;
    centerX = clamp(centerX, half, image.naturalWidth - half);
    centerY = clamp(centerY, half, image.naturalHeight - half);
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, SIZE, SIZE);
    context.imageSmoothingQuality = "high";
    context.drawImage(image, centerX - half, centerY - half, side, side, 0, 0, SIZE, SIZE);
    form.querySelector("output").textContent = fmtNumber(Number(zoom.value)) + "×";
  }
  function move(x, y) {
    const scale = cropSide() / canvas.getBoundingClientRect().width;
    centerX -= x * scale;
    centerY -= y * scale;
    draw();
  }
  picker.addEventListener("change", async () => {
    const file = picker.files[0];
    if (!file) return;
    const token = ++selection;
    picker.value = "";
    decoding = true;
    image = null;
    photoError.textContent = status.textContent = "";
    showSelection();
    updateForm();
    try {
      const decoded = await readPhoto(file);
      if (token !== selection) return;
      image = decoded;
      centerX = image.naturalWidth / 2;
      centerY = image.naturalHeight / 2;
      zoom.value = "1";
      showSelection();
      draw();
    } catch {
      if (token === selection) photoError.textContent = t("profile.imageError");
    } finally {
      if (token === selection) { decoding = false; updateForm(); }
    }
  }, listeners);

  zoom.addEventListener("input", () => { if (image && !saving) draw(); }, listeners);
  canvas.addEventListener("pointerdown", event => {
    if (!image || saving || pointer || event.button !== 0) return;
    canvas.setPointerCapture(event.pointerId);
    pointer = {id: event.pointerId, x: event.clientX, y: event.clientY};
  }, listeners);
  canvas.addEventListener("pointermove", event => {
    if (event.pointerId !== pointer?.id || !image || saving) return;
    move(event.clientX - pointer.x, event.clientY - pointer.y);
    pointer.x = event.clientX;
    pointer.y = event.clientY;
  }, listeners);
  canvas.addEventListener("lostpointercapture", () => { pointer = null; }, listeners);
  canvas.addEventListener("keydown", event => {
    const arrows = {ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1]};
    if (!Object.hasOwn(arrows, event.key) || !image || saving) return;
    event.preventDefault();
    const step = event.shiftKey ? 12 : 3;
    move(...arrows[event.key].map(delta => delta * step));
  }, listeners);
  field.addEventListener("input", () => {
    field.removeAttribute("aria-invalid");
    nameError.textContent = status.textContent = "";
    updateForm();
  }, listeners);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (saving || decoding) return;
    const value = normalize(field.value), changed = value !== original;
    if (changed && (!value || [...value].length > 32 || /[\u0000-\u001f\u007f-\u009f]/u.test(value))) {
      nameError.textContent = t("profile.nameError");
      field.setAttribute("aria-invalid", "true");
      field.focus();
      return;
    }
    if (!changed && !image) return;
    saving = true;
    status.textContent = "";
    updateForm();
    try {
      const body = {revision};
      if (changed) body.displayName = value;
      if (image) body.avatar = await encodePhoto(canvas);
      const response = await fetch("./api/member/identity", {method: "POST", credentials: "same-origin",
        headers: {"Content-Type": "application/json"}, body: JSON.stringify(body), signal: abort.signal});
      const data = await response.json();
      if (response.ok && data.ok && data.account) {
        if (!abort.signal.aborted) onSaved(data.account);
      } else {
        const key = response.status === 409 ? "profile.conflict" : response.status === 401 ? "member.unauthorized" : "profile.saveError";
        status.textContent = t(key);
      }
    } catch (error) {
      if (!abort.signal.aborted) status.textContent = t(error.message === "invalid_image" ? "profile.imageError" : "profile.saveError");
    } finally {
      saving = false;
      if (!abort.signal.aborted) updateForm();
    }
  }, listeners);
  if (image) {
    zoom.value = draft.zoom;
    showSelection();
    draw();
  }
  updateForm();
  const dispose = () => {
    selection++;
    abort.abort();
    image = pointer = null;
  };
  dispose.draft = () => ({name: field.value, image, centerX, centerY, zoom: zoom.value, revision});
  return dispose;
}
