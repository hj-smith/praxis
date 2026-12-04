import { devicePairingAvailable, requestDeviceToken } from "../../../../src/server/desktop-access.ts";
import { deviceServerInfo, pairingEnabled, verifyDeviceToken } from "../../../../src/server/device-pairing.ts";
import { json } from "../_http.ts";

export function GET(request: Request) {
	if (!devicePairingAvailable() || !pairingEnabled()) return json({ error: "Device pairing is disabled." }, 403);
	const token = requestDeviceToken(request.headers);
	const device = token && verifyDeviceToken(token);
	if (!device) return json({ error: "A valid device token is required." }, 401, { "WWW-Authenticate": "Bearer" });
	return json({ ok: true, ...deviceServerInfo(), deviceId: device.id, deviceName: device.name });
}
