import { jsonResponse } from "../../../lib/http.js";

export function handleHealth(request) {
  if (request && request.method && request.method !== "GET") {
    return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { Allow: "GET" });
  }
  return jsonResponse(200, {
    ok: true,
    service: "ps5stats",
    version: "0.2.0",
  });
}

export async function onRequestGet(context) {
  return handleHealth(context?.request);
}

export async function onRequest(context) {
  return handleHealth(context?.request);
}
