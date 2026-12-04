import { devicePairingAvailable } from "../../../../src/server/desktop-access.ts";
import { exchangePairingCode, pairingEnabled } from "../../../../src/server/device-pairing.ts";
import { json, pairingResponse } from "../_http.ts";

export async function POST(request: Request) {
	if (!devicePairingAvailable() || !pairingEnabled()) return json({ error: "Device pairing is disabled." }, 403);
	const body = await request.json().catch(() => null) as { code?: unknown; deviceName?: unknown; platform?: unknown } | null;
	if (typeof body?.code !== "string" || typeof body.deviceName !== "string" || typeof body.platform !== "string") {
		return json({ error: "code, deviceName and platform must be strings." }, 400);
	}
	const { code } = body;
	const deviceName = body.deviceName.trim();
	const platform = body.platform.trim();
	if (!deviceName || deviceName.length > 100 || !platform || platform.length > 40) {
		return json({ error: "deviceName must be 1–100 characters and platform 1–40 characters." }, 400);
	}
	return pairingResponse(() => exchangePairingCode({ code, deviceName, platform }));
}
