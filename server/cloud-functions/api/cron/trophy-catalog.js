import { timingSafeEqual } from "node:crypto";
import config from "../../../edgeone.json" with { type: "json" };
import { privateJsonResponse, readBodyWithLimit } from "../../../lib/http.js";
import { getPs5Store } from "../../../lib/store.js";
import { refreshDailyCatalog } from "../../../lib/trophies/daily.js";

const ticket = config.schedules.find(task => task.name === "daily-psn-trophy-catalog")?.payload?.ticket;
const validTicket = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
let active = null;

export async function handleTrophySchedule(request, expected, run) {
  if (request.method !== "POST") return privateJsonResponse(405, {ok: false}, {Allow: "POST"});
  if (!validTicket(expected)) return privateJsonResponse(503, {ok: false});
  const body = await readBodyWithLimit(request, 512);
  if (body.error) return privateJsonResponse(body.status, {ok: false});
  let provided;
  try { provided = JSON.parse(body.buffer.toString("utf8"))?.ticket; } catch {}
  if (!validTicket(provided) || !timingSafeEqual(Buffer.from(provided), Buffer.from(expected))) {
    return privateJsonResponse(403, {ok: false});
  }
  try {
    const report = await run();
    console.log("daily-psn-trophy-catalog", report.finishedAt, report.status, report.sets, report.trophies);
    return privateJsonResponse(report.status === "ok" ? 200 : 503, report);
  } catch {
    console.error("daily-psn-trophy-catalog failed to read or publish its run");
    return privateJsonResponse(503, {ok: false, error: "catalog_refresh_failed"});
  }
}

export function onRequest(context) {
  return handleTrophySchedule(context.request, ticket, () => {
    if (!active) active = refreshDailyCatalog(getPs5Store()).finally(() => { active = null; });
    return active;
  });
}
export const onRequestPost = onRequest;
