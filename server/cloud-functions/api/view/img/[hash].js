import { getEnv, privateJsonResponse } from "../../../../lib/http.js";
import { getPs5Store } from "../../../../lib/store.js";
import { handleViewImg } from "../../../../lib/viewHandlers.js";

export { handleViewImg };

export async function onRequestGet(context) {
  try {
    return await handleViewImg(
      context.request,
      getEnv(context),
      getPs5Store(),
      Date.now,
      context?.params?.hash || null
    );
  } catch {
    return privateJsonResponse(500, { ok: false, error: "internal_error" });
  }
}

export async function onRequest(context) {
  if (context?.request?.method === "GET") {
    return onRequestGet(context);
  }
  return privateJsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "GET" });
}
