import { referenceHandler } from "../../../lib/trophies/referenceHandlers.js";

export const onRequest = referenceHandler(false);
export const onRequestGet = onRequest;
