import { pairingRoute } from "../../../lib/deviceHandlers.js";

export const onRequest = pairingRoute("poll");
export const onRequestPost = onRequest;
