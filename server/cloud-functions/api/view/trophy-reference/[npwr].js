import { referenceHandler } from "../../../../lib/trophies/referenceHandlers.js";

export const onRequest = referenceHandler(true);
export const onRequestGet = onRequest;
