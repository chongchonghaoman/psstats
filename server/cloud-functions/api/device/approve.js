import { pairingRoute } from "../../../lib/deviceHandlers.js";

export const onRequest = pairingRoute("approve");
export const onRequestPost = onRequest;
