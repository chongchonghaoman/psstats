import { pairingRoute } from "../../../lib/deviceHandlers.js";

export const onRequest = pairingRoute("start");
export const onRequestPost = onRequest;
