import { barkServer, readPairingBark, writePairingBark } from "../../../../src/server/pairing-bark.ts";
import { desktopPairingRefusal, json } from "../_http.ts";

export function GET(request: Request) {
	const refusal = desktopPairingRefusal(request);
	if (refusal) return refusal;
	const settings = readPairingBark();
	return json({ server: settings?.server ?? "", hasDeviceKey: Boolean(settings?.deviceKey) });
}

export async function PUT(request: Request) {
	const refusal = desktopPairingRefusal(request);
	if (refusal) return refusal;
	const body = await request.json().catch(() => null) as { server?: unknown; deviceKey?: unknown } | null;
	if (typeof body?.server !== "string" || typeof body.deviceKey !== "string") return json({ error: "请填写 Bark 服务器地址和设备密钥。" }, 400);
	if (!body.server.trim() && !body.deviceKey.trim()) {
		writePairingBark(undefined);
		return GET(request);
	}
	const server = barkServer(body.server.trim());
	const deviceKey = body.deviceKey.trim() || readPairingBark()?.deviceKey;
	if (!server || !deviceKey) return json({ error: "请填写有效的 Bark 服务器地址和设备密钥。" }, 400);
	writePairingBark({ server, deviceKey });
	return GET(request);
}
