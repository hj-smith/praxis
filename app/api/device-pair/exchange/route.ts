import { BROWSER_PAIRING_COOKIE, devicePairingAvailable, isPraxisRemote } from "../../../../src/server/desktop-access.ts";
import { exchangePairingCode, PairingError, pairingEnabled } from "../../../../src/server/device-pairing.ts";
import { json, pairingResponse } from "../_http.ts";

export async function POST(request: Request) {
	const body = await request.json().catch(() => null) as { code?: unknown; deviceName?: unknown; platform?: unknown; browser?: unknown } | null;
	if (body?.browser === true && isPraxisRemote(request.headers)) {
		if (!devicePairingAvailable() || !pairingEnabled()) return json({ error: "请在电脑端开启手机连接。" }, 403);
		if (typeof body.code !== "string" || !/^\d{6}$/.test(body.code)) return json({ error: "请输入 6 位配对码。" }, 400);
		try {
			const { token } = exchangePairingCode({ code: body.code, deviceName: "公网浏览器", platform: "browser" });
			return json({ ok: true }, 200, {
				"Set-Cookie": `${BROWSER_PAIRING_COOKIE}=${token}; Path=/learn/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`,
			});
		} catch (error) {
			if (!(error instanceof PairingError)) throw error;
			if (error.status === 429) return json({ error: "尝试次数过多，请稍后再试。" }, 429, { "Retry-After": "60" });
			return json({ error: "配对码无效或已过期，请重新获取。" }, error.status);
		}
	}
	if (!devicePairingAvailable() || !pairingEnabled()) return json({ error: "Device pairing is disabled." }, 403);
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
