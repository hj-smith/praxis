import { getPairingState } from "../../../../src/server/device-pairing.ts";
import { desktopPairingRefusal, json } from "../_http.ts";

export function GET(request: Request) {
	return desktopPairingRefusal(request) ?? json(getPairingState());
}
