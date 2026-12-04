import { createPairingCode } from "../../../../src/server/device-pairing.ts";
import { desktopPairingRefusal, pairingResponse } from "../_http.ts";

export function POST(request: Request) {
	return desktopPairingRefusal(request) ?? pairingResponse(createPairingCode);
}
