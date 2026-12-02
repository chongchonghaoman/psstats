import { getEnv, privateJsonResponse } from "../../../../lib/http.js";
import { getPs5Store } from "../../../../lib/store.js";
import { handleViewGame } from "../../../../lib/viewHandlers.js";

export { handleViewGame };

export async function onRequestGet(context) {
  try {
    return await handleViewGame(
      context.request,
      getEnv(context),
      getPs5Store(),
      Date.now,
      context?.params?.titleId || null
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
