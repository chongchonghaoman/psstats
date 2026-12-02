import { dailyStatusKey } from "../../../lib/trophies/daily.js";
import { makeViewJsonContextHandler } from "../../../lib/viewHandlers.js";

const handlers = makeViewJsonContextHandler(dailyStatusKey);
export const onRequestGet = handlers.onRequestGet;
export const onRequest = handlers.onRequest;
