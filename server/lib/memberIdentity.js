import { randomBytes } from "node:crypto";
import { usernamePrefix } from "./accounts.js";
import { sha256Hex } from "./auth.js";
import { toArrayBuffer } from "./http.js";
import { listKeys } from "./store.js";

export const PLAYER_NUMBER = /^[A-Z0-9]{16}$/;
export const MAX_AVATAR_BYTES = 96 * 1024;
const versionPattern = /^\d{10}-[a-f0-9]{24}$/;
const privateBlob = {cacheControl: "private, no-store"};
const prefix = id => `accounts/public/identity/${id}/`;
const photoKey = (id, version) => `accounts/public/avatars/${id}/${version}.jpg`;
export const displayNamesPrefix = name => usernamePrefix(name, "social-display");
const nameKey = (id, version, name) => displayNamesPrefix(name) + version + "/" + id + ".json";

export function displayNameValue(value) {
  if (typeof value !== "string") return null;
  const name = value.normalize("NFC").trim();
  return name && [...name].length <= 32 && !/[\u0000-\u001f\u007f-\u009f]/u.test(name) ? name : null;
}

// The browser submits its canvas export. Check the JPEG frame size before publishing it.
export function avatarBytes(value) {
  if (typeof value !== "string" || value.length > Math.ceil(MAX_AVATAR_BYTES / 3) * 4) return null;
  const bytes = Buffer.from(value, "base64");
  if (bytes.length < 20 || bytes.length > MAX_AVATAR_BYTES || bytes.toString("base64") !== value ||
      bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return null;
  let squareFrame = false;
  for (let offset = 2; offset + 4 < bytes.length;) {
    if (bytes[offset++] !== 0xff) return null;
    while (bytes[offset] === 0xff) offset++;
    if (offset + 3 > bytes.length) return null;
    const marker = bytes[offset++], size = bytes.readUInt16BE(offset);
    if (size < 2 || offset + size > bytes.length - 2) return null;
    if (marker === 0xc0 || marker === 0xc2) {
      if (squareFrame || size < 11 || bytes[offset + 2] !== 8 ||
          bytes.readUInt16BE(offset + 3) !== 256 || bytes.readUInt16BE(offset + 5) !== 256) return null;
      squareFrame = true;
    } else if (marker === 0xda) {
      return squareFrame && size >= 6 && offset + size < bytes.length - 2 ? bytes : null;
    }
    offset += size;
  }
  return null;
}

async function versions(store, id) {
  const base = prefix(id);
  return (await listKeys(store, base)).map(key => key.slice(base.length, -5))
    .filter(version => versionPattern.test(version)).sort().reverse();
}

export async function readIdentity(store, id) {
  if (!PLAYER_NUMBER.test(id)) throw new Error("Invalid player number");
  // A concurrent edit can retire a version between the list and the read.
  for (let attempt = 0; attempt < 3; attempt++) {
    const [version] = await versions(store, id);
    if (!version) return {};
    const fields = await store.get(prefix(id) + version + ".json", {type: "json"});
    if (fields) return {...fields, profileRevision: version};
  }
  throw new Error("Profile changed during read");
}

async function retireVersion(store, id, version) {
  const key = prefix(id) + version + ".json";
  const fields = await store.get(key, {type: "json"});
  if (!fields) return;
  await store.delete(key);
  await Promise.all([
    fields.avatarHash && store.delete(photoKey(id, version)),
    fields.displayName && store.delete(nameKey(id, version, fields.displayName)),
  ]);
}

export async function readAvatar(store, id, hash) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const current = await readIdentity(store, id);
    if (current.avatarHash !== hash) return null;
    const bytes = await store.get(photoKey(id, current.profileRevision), {type: "arrayBuffer"});
    if (bytes) return bytes;
  }
  return null;
}

export async function saveIdentity(store, account, {revision, displayName, avatar}) {
  const id = account.loginId;
  const old = await readIdentity(store, id);
  const name = displayName ?? old.displayName;
  const hash = avatar ? sha256Hex(avatar) : old.avatarHash;
  // Retrying a committed edit after losing the response is a successful no-op.
  if (name === old.displayName && hash === old.avatarHash) return {...account, ...old};
  if (revision !== (old.profileRevision || "")) return null;

  // Pages Blob has no compare-and-swap. As with game snapshots, immutable versions
  // select a deterministic winner. Each version owns its photo so retiring an old
  // version (or running the console archive GC) cannot delete the current picture.
  const generation = Number(revision.slice(0, 10)) + 1;
  const version = String(generation).padStart(10, "0") + "-" + randomBytes(12).toString("hex");
  const metadataKey = prefix(id) + version + ".json";
  const fields = {};
  if (name) fields.displayName = name;
  if (hash) fields.avatarHash = hash;
  const staged = [];
  try {
    if (hash) {
      const bytes = avatar ? toArrayBuffer(avatar) : await store.get(photoKey(id, revision), {type: "arrayBuffer"});
      if (!bytes) return null;
      staged.push(photoKey(id, version));
      await store.set(staged.at(-1), bytes, privateBlob);
    }
    if (name) {
      staged.push(nameKey(id, version, name));
      await store.set(staged.at(-1), JSON.stringify({loginId: id}), privateBlob);
    }
    await store.set(metadataKey, JSON.stringify(fields), privateBlob);
  } catch (error) {
    // A lost acknowledgement may follow a committed write. Keep its dependencies.
    const committed = await store.get(metadataKey, {type: "json"});
    if (!committed) await Promise.allSettled(staged.map(key => store.delete(key)));
    throw error;
  }
  const [winner, ...obsolete] = await versions(store, id);
  await Promise.allSettled(obsolete.map(item => retireVersion(store, id, item)));
  return winner === version ? {...account, ...fields, profileRevision: version} : null;
}
