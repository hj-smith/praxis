import { authStore } from "../store/auth.ts";

const BARK_KEY = "PRAXIS_PAIRING_BARK";
const chinaTime = new Intl.DateTimeFormat("zh-CN", {
	dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Shanghai", hour12: false,
});

type BarkSettings = { server: string; deviceKey: string };

export function readPairingBark(): BarkSettings | undefined {
	const value = authStore.authVars()[BARK_KEY];
	return value ? JSON.parse(value) as BarkSettings : undefined;
}

export function writePairingBark(settings: BarkSettings | undefined) {
	if (settings) authStore.setAuthVar(BARK_KEY, JSON.stringify(settings));
	else authStore.deleteAuthVar(BARK_KEY);
}

export function barkServer(raw: string): string | undefined {
	try {
		const url = new URL(raw);
		if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return;
		return url.href.replace(/\/+$/, "");
	} catch { return; }
}

export async function pushPairingCode(settings: BarkSettings, code: string, source: string, title = "Praxis 配对码") {
	const response = await fetch(`${settings.server}/push`, {
		method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8_000),
		headers: { "Content-Type": "application/json; charset=utf-8", "User-Agent": "Praxis-Bark/1.0" },
		body: JSON.stringify({
			device_key: settings.deviceKey, title,
			body: `${code}\n来自 ${source} · ${chinaTime.format(new Date())}（北京时间）`,
			group: "Praxis", level: "timeSensitive",
		}),
	});
	if (!response.ok) return { ok: false, status: response.status };
	const result = await response.json() as { code?: number };
	return { ok: result.code === 200, status: response.status };
}
