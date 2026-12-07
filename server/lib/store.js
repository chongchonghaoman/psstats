import { getStore } from "@edgeone/pages-blob";

export const STORE_NAME = "ps5stats";
export const DEFAULT_QUOTA_BYTES = 900 * 1024 * 1024; // 900 MiB
export const USAGE_KEY = "stats/usage.json";

let ps5Store;

export function getPs5Store() {
  // Each SDK call constructs a client for this deployment's same named store.
  return ps5Store ??= getStore({ name: STORE_NAME, consistency: "strong" });
}

export function resolveStore(store) {
  return typeof store === "function" ? store() : store;
}

export async function getJson(store, key, fallback = null) {
  try {
    const val = await store.get(key, { type: "json" });
    return val === null || val === undefined ? fallback : val;
  } catch {
    return fallback;
  }
}

export async function setJson(store, key, value) {
  await store.set(key, JSON.stringify(value));
}

export async function hasKey(store, key) {
  if (typeof store.getMetadata === "function") {
    const meta = await store.getMetadata(key);
    return meta !== null && meta !== undefined;
  }
  const val = await store.get(key, { type: "text" });
  return val !== null && val !== undefined;
}

export function getQuotaLimit(env = {}) {
  const raw = env?.PS5_QUOTA_BYTES;
  if (raw !== undefined && raw !== null && raw !== "") {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n >= 0) {
      return n;
    }
  }
  return DEFAULT_QUOTA_BYTES;
}

export async function readUsage(store) {
  const raw = await getJson(store, USAGE_KEY, null);
  const bytes = Number.isFinite(raw?.bytes) && raw.bytes >= 0 ? raw.bytes : 0;
  const objects = Number.isFinite(raw?.objects) && raw.objects >= 0 ? raw.objects : 0;
  return { bytes, objects };
}

export async function writeUsage(store, usage) {
  const clean = {
    bytes: Math.max(0, Math.floor(Number(usage?.bytes) || 0)),
    objects: Math.max(0, Math.floor(Number(usage?.objects) || 0)),
  };
  await setJson(store, USAGE_KEY, clean);
  return clean;
}

export async function listKeys(store, prefix) {
  if (typeof store.list !== "function") {
    return [];
  }
  const keys = [];
  let cursor = undefined;
  while (true) {
    const res = await store.list(cursor ? { prefix, cursor } : { prefix });
    if (Array.isArray(res?.blobs)) {
      for (const blob of res.blobs) {
        if (blob?.key) {
          keys.push(blob.key);
        }
      }
    }
    if (!res?.cursor) {
      break;
    }
    cursor = res.cursor;
  }
  return keys;
}
