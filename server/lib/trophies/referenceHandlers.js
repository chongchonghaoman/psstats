import { getEnv, privateJsonResponse, resolveNowMs } from "../http.js";
import { getPs5Store, resolveStore } from "../store.js";
import { authenticateViewRequest } from "../viewAuth.js";
import { browseDirectory } from "./directory.js";
import { referenceByPack, referenceLocales } from "./reference.js";
import { referencePlatforms, validPack } from "./psray.js";

function listParams(url) {
  const query = (url.searchParams.get("q") || "").normalize("NFKC").trim();
  const platform = (url.searchParams.get("platform") || "").toUpperCase();
  const page = url.searchParams.get("page") || "1";
  const lang = url.searchParams.get("lang") ?? "zh-CN";
  if (!Object.hasOwn(referenceLocales, lang) || query.length > 120 || /[\u0000-\u001f]/u.test(query) ||
      (platform && platform !== "ALL" && !referencePlatforms.includes(platform)) || !/^[1-9][0-9]{0,5}$/.test(page)) return null;
  return {query, platform:platform === "ALL" ? "" : platform, page:Number(page), lang:referenceLocales[lang]};
}

export async function handleTrophyReference(request, env, store, {detail = false, now = Date.now, readPage, retrieve} = {}) {
  if (request.method !== "GET") return privateJsonResponse(405, {ok:false}, {Allow:"GET"});
  const auth = authenticateViewRequest(request, env, now);
  if (!auth.ok) return auth.response;
  const url = new URL(request.url);
  const npwr = url.pathname.split("/").at(-1).toUpperCase();
  const params = detail ? null : listParams(url);
  const locale = detail ? url.searchParams.get("lang") : null;
  if (detail ? (!validPack(npwr) || (locale !== null && !Object.hasOwn(referenceLocales, locale))) : !params) return privateJsonResponse(400, {ok:false, error:"invalid_reference"});
  try {
    const time = resolveNowMs(now);
    const data = detail
      ? await referenceByPack(npwr, resolveStore(store), {now:time, retrieve, locale})
      : await browseDirectory(resolveStore(store), params, {now:time, readPage});
    return data ? privateJsonResponse(200, data) : privateJsonResponse(404, {ok:false, error:"unknown_trophy_set"});
  } catch {
    return privateJsonResponse(503, {ok:false, error:"reference_unavailable"});
  }
}

export function referenceHandler(detail) {
  return context => handleTrophyReference(context.request, getEnv(context), getPs5Store, {detail});
}
