import { devicePairingAvailable, isPraxisRemote } from "../../../../src/server/desktop-access.ts";
import { createPairingCode, PairingError } from "../../../../src/server/device-pairing.ts";
import { pushPairingCode, readPairingBark } from "../../../../src/server/pairing-bark.ts";
import { desktopPairingRefusal, json } from "../_http.ts";

export async function POST(request: Request) {
	const remote = isPraxisRemote(request.headers);
	if (!remote) {
		const refusal = desktopPairingRefusal(request);
		if (refusal) return refusal;
	}
	if (!devicePairingAvailable()) return json({ error: "请在电脑端开启手机连接。" }, 403);
	const settings = readPairingBark();
	if (!settings) return json({ error: "电脑还未配置 Bark，可以在电脑上生成配对码。" }, 409);
	try {
		const { code } = createPairingCode();
		const result = await pushPairingCode(settings, code, remote ? "公网浏览器" : "电脑设置");
		if (result.ok) return json({ ok: true });
		return json({ error: `Bark 推送失败（HTTP ${result.status}），请稍后重试。` }, 502);
	} catch (error) {
		if (error instanceof PairingError) return json({ error: "请在电脑端开启手机连接。" }, error.status);
		return json({ error: "无法连接 Bark，请检查电脑端的推送设置。" }, 502);
	}
}
