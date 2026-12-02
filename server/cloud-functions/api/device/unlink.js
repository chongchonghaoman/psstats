import { pairingRoute } from "../../../lib/deviceHandlers.js";

export const onRequest = pairingRoute("unlink");
export const onRequestPost = onRequest;
