import { pairingRoute } from "../../../lib/deviceHandlers.js";

export const onRequest = pairingRoute("status");
export const onRequestGet = onRequest;
