import { getEnv, HEX64_RE, privateJsonResponse, resolveNowMs } from "./http.js";
import { readCoverImage } from "./coverThumbnail.js";
import { getPs5Store, resolveStore } from "./store.js";
import { authenticateViewRequest } from "./viewAuth.js";
import { accountStore, isMemberCoverAllowed } from "./memberStore.js";
import { attachTrophyMetadata } from "./trophies/catalog.js";

const TITLE_ID_RE = /^[A-Za-z0-9_-]{4,32}$/;

export async function handleViewJson(request, env = {}, store, now = Date.now, blobKey) {
  const method = request?.method || "GET";
  if (method !== "GET") {
    return privateJsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "GET" });
  }
  const auth = authenticateViewRequest(request, env, now);
  if (!auth.ok) {
    return auth.response;
  }
  const scoped = accountStore(store, auth.account);
  const data = await scoped.get(blobKey, {type: "json"});
  if (!data) {
    return privateJsonResponse(404, { ok: false, error: "not_found" });
  }
  return privateJsonResponse(200, data);
}

export async function handleViewGame(request, env = {}, store, now = Date.now, titleIdParam = null) {
  const method = request?.method || "GET";
  if (method !== "GET") {
    return privateJsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "GET" });
  }
  const auth = authenticateViewRequest(request, env, now);
  if (!auth.ok) {
    return auth.response;
  }
  let titleId = titleIdParam;
  if (!titleId && request?.url) {
    const pathname = new URL(request.url, "https://ps.metrolabs.mobi").pathname;
    const m = /\/api\/view\/game\/([^/]+)$/.exec(pathname);
    if (m) titleId = decodeURIComponent(m[1]);
  }
  if (!titleId || !TITLE_ID_RE.test(titleId)) {
    return privateJsonResponse(400, { ok: false, error: "invalid_title_id" });
  }
  const resolvedStore = resolveStore(store);
  const data = await accountStore(resolvedStore, auth.account).get(`view/game/${titleId}.json`, {type: "json"});
  if (!data) {
    return privateJsonResponse(404, { ok: false, error: "not_found" });
  }
  const locale = new URL(request.url).searchParams.get("lang");
  return privateJsonResponse(200, await attachTrophyMetadata(data, resolvedStore, {now: resolveNowMs(now), locale}));
}

export function detectStrictImageType(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return "image/png";
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function detectImageContentType(buf) {
  return detectStrictImageType(buf) || "image/png";
}

export async function handleViewImg(request, env = {}, store, now = Date.now, hashParam = null) {
  const method = request?.method || "GET";
  if (method !== "GET") {
    return privateJsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "GET" });
  }
  const auth = authenticateViewRequest(request, env, now);
  if (!auth.ok) {
    return auth.response;
  }
  let hash = hashParam;
  if (!hash && request?.url) {
    const pathname = new URL(request.url, "https://ps.metrolabs.mobi").pathname;
    const m = /\/api\/view\/img\/([^/]+)$/.exec(pathname);
    if (m) hash = decodeURIComponent(m[1]);
  }
  if (!hash || !HEX64_RE.test(hash)) {
    return privateJsonResponse(400, { ok: false, error: "invalid_hash" });
  }
  const h = hash.toLowerCase();
  const resolvedStore = resolveStore(store);
  if (!await isMemberCoverAllowed(resolvedStore, auth.account, h, auth.nowMs)) {
    return privateJsonResponse(404, { ok: false, error: "not_found" });
  }
  const thumbnail = new URL(request.url).searchParams.get("thumb") === "v1";
  const buf = await readCoverImage(resolvedStore, h, thumbnail);
  if (!buf) {
    return privateJsonResponse(404, { ok: false, error: "not_found" });
  }
  return new Response(buf, {
    status: 200,
    headers: {
      "Content-Type": detectImageContentType(buf),
      // Authorize this immutable artwork for the verified member's app cache.
      "X-PSStats-Member": auth.account.id,
      "Cache-Control": "private, max-age=31536000, immutable",
      "Vary": "Cookie",
    },
  });
}

export function makeViewJsonContextHandler(blobKey) {
  return {
    onRequestGet: async (context) => {
      try {
        return await handleViewJson(context.request, getEnv(context), getPs5Store(), Date.now, blobKey);
      } catch {
        return privateJsonResponse(500, { ok: false, error: "internal_error" });
      }
    },
    onRequest: async (context) => {
      if (context?.request?.method === "GET") {
        try {
          return await handleViewJson(context.request, getEnv(context), getPs5Store(), Date.now, blobKey);
        } catch {
          return privateJsonResponse(500, { ok: false, error: "internal_error" });
        }
      }
      return privateJsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "GET" });
    },
  };
}
