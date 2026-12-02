import { makeViewJsonContextHandler } from "../../../lib/viewHandlers.js";

const handlers = makeViewJsonContextHandler("view/summary.json");
export const onRequestGet = handlers.onRequestGet;
export const onRequest = handlers.onRequest;
export { handleViewJson } from "../../../lib/viewHandlers.js";
