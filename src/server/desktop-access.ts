import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { verifyDeviceToken } from "./device-pairing.ts";

export const BROWSER_PAIRING_COOKIE = "praxis-browser-device";
export const REMOTE_PAIRING_REQUIRED = "请先配对连接这台电脑。";

export function isPraxisRemote(headers: Headers): boolean {
	return headers.get("x-praxis-remote") === "1";
}

export function requestPairedDevice(headers: Headers, ...cookies: string[]) {
	const token = requestDeviceToken(headers);
	const device = token && verifyDeviceToken(token);
	if (device) return device;
	const cookieFields = headers.get("cookie")?.split(";").map(field => field.trim()) ?? [];
	for (const name of cookies) {
		const value = cookieFields.find(field => field.startsWith(`${name}=`))?.slice(name.length + 1);
		const paired = value && verifyDeviceToken(value);
		if (paired) return paired;
	}
}

export function publicRemotePath(path: string, method: string): boolean {
	if (method === "POST") return path === "/api/device-pair/exchange" || path === "/api/device-pair/push";
	if (method !== "GET" && method !== "HEAD") return false;
	return path === "/connect" || path === "/api/health" || path === "/favicon.ico" ||
		path.startsWith("/_next/") || /^\/icons\/(?:apple-touch-icon|icon-192|icon-512)\.png$/.test(path);
}

/** Browser-only mode: `next dev` / `next start` without the desktop shell's
 * per-launch secret. */
export function browserOnlyMode(env: Record<string, string | undefined> = process.env): boolean {
	return env.LH_DESKTOP_SERVER !== "1" && !env.LH_DESKTOP_API_SECRET;
}

/** Per-launch desktop HTTP capability. This is not an OS-user malware
 * boundary and is not an OAuth credential. Browser-only mode is checked by
 * browserAPIRefusal instead. */
export function desktopAPIAuthorized(
	headers: Headers,
	env: Record<string, string | undefined> = process.env,
): boolean {
	if (isPraxisRemote(headers)) return false;
	const expected = env.LH_DESKTOP_API_SECRET;
	if (browserOnlyMode(env)) return true;
	if (!expected || expected.length < 64) return false;
	const supplied = headers.get("x-learnharness-desktop");
	if (!supplied) return false;
	const actual = Buffer.from(supplied);
	const wanted = Buffer.from(expected);
	return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

/** Same-origin browser controls, not user authentication. Web/dev deliberately
 * retains the existing shared-server/API-key trust model. Never trust forwarded
 * origins or add CORS grants here. A public deployment needs its own access gate. */
export function subscriptionRequestOrigin(request: Request): string | undefined {
	try {
		const url = new URL(request.url);
		const host = request.headers.get("host") ?? url.host;
		const addressed = new URL(`${url.protocol}//${host}`);
		if (!["http:", "https:"].includes(addressed.protocol) || addressed.username || addressed.password || addressed.pathname !== "/" || addressed.search || addressed.hash) return;
		return addressed.origin;
	} catch { return; }
}

/** DNS rebinding needs an attacker-owned DNS name, so localhost names and IP
 * literals are always safe. Any other name must be listed in LH_ALLOWED_HOSTS
 * (comma-separated, case-insensitive, port ignored). */
export function browserHostAllowed(host: string | null, env: Record<string, string | undefined> = process.env): boolean {
	if (!host) return false;
	let hostname: string;
	try {
		hostname = new URL(`http://${host}`).hostname.toLowerCase();
	} catch {
		return false;
	}
	if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
	if (isIP(hostname.replace(/^\[|\]$/g, "")) !== 0) return true;
	const allowed = (env.LH_ALLOWED_HOSTS ?? "").split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
	return allowed.includes(hostname);
}

/** Shared by Proxy and the streamed document route that deliberately bypasses
 * Proxy's truncated body clone. Check before any route-specific work. */
export function apiRequestRefusal(request: Request, env: Record<string, string | undefined> = process.env): string | undefined {
	if (browserOnlyMode(env)) return browserAPIRefusal(request, env);
	if (desktopAPIAuthorized(request.headers, env)) return;

	const pathname = new URL(request.url).pathname.replace(/\/$/, "");
	const remote = isPraxisRemote(request.headers);
	if (remote && publicRemotePath(pathname, request.method)) return browserAPIRefusal(request, env);
	if (devicePairingAvailable(env)) {
		if (pathname === "/api/device-pair/exchange" && request.method === "POST") return;
		if (pathname === "/api/device-pair/ping" && (request.method === "GET" || request.method === "HEAD")) return;
		if (pathname === "/api/health" || DEVICE_LEARNING_PATHS.test(pathname) || pairedModelRoute(pathname, request.method)) {
			const device = remote
				? requestPairedDevice(request.headers, BROWSER_PAIRING_COOKIE)
				: requestPairedDevice(request.headers);
			if (device) return;
		}
	}
	return "Desktop API access requires the trusted LearnHarness window.";
}

const DEVICE_LEARNING_PATHS = /^\/api\/(?:chats|graph|review|language|plan|today|companion|library|profile|speech)(?:\/|$)/;

function pairedModelRoute(pathname: string, method: string): boolean {
	if (pathname === "/api/feedback") return method === "GET" || method === "POST";
	if (method === "GET") return ["/api/settings", "/api/models", "/api/model-services", "/api/antigravity", "/api/claude-code", "/api/walk", "/api/chem"].includes(pathname)
		|| /^\/api\/source-figures\/[^/]+(?:\/[^/]+)?$/.test(pathname)
		|| pathname === "/api/recall/suggestions" || pathname === "/api/inbox" || pathname === "/api/search" || pathname === "/api/settings/prompts" || pathname === "/api/themes"
		|| pathname === "/api/settings/subscription-status"
		|| pathname === "/api/activity" || pathname === "/api/events" || pathname === "/api/plugins" || pathname === "/api/missions"
		|| /^\/api\/missions\/[^/]+$/.test(pathname)
		|| /^\/api\/illustrate\/[a-zA-Z0-9_-]+$/.test(pathname);
	const promptSegment = /^\/api\/settings\/prompts\/[a-zA-Z0-9._/-]+$/.test(pathname);
	if (method === "PUT") return promptSegment || /^\/api\/settings\/(models|agent|appearance|graph|compaction|claudeCode|antigravity)$/.test(pathname);
	if (method === "DELETE" && promptSegment) return true;
	if (method === "PATCH" || method === "DELETE") return /^\/api\/missions\/[^/]+$/.test(pathname);
	return method === "POST" && (["/api/chat", "/api/model-services", "/api/activity/abort", "/api/attachments",
		"/api/illustrate", "/api/translate-thinking", "/api/walk", "/api/recall/feedback", "/api/missions",
		"/api/micro-lab", "/api/plot", "/api/feynman", "/api/arena"].includes(pathname) || /^\/api\/missions\/[^/]+(?:\/(prune|restore))?$/.test(pathname));
}

export function devicePairingAvailable(env: Record<string, string | undefined> = process.env): boolean {
	return browserOnlyMode(env) || (env.LH_DESKTOP_API_SECRET?.length ?? 0) >= 64;
}

export function requestDeviceToken(headers: Headers): string | undefined {
	const authorization = headers.get("authorization");
	if (authorization !== null) return /^Bearer\s+(\S+)$/i.exec(authorization)?.[1];
	return headers.get("x-praxis-device-token") ?? undefined;
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Browser-only API gate: a Host check against DNS rebinding and a
 * cross-site check on writes. Writes without Origin or Sec-Fetch-Site come
 * from non-browser clients and are allowed. Returns the refusal, if any. */
export function browserAPIRefusal(request: Request, env: Record<string, string | undefined> = process.env): string | undefined {
	if (!browserHostAllowed(request.headers.get("host") ?? new URL(request.url).host, env)) {
		return "This host name is not allowed. Use localhost or an IP address, or add the name to LH_ALLOWED_HOSTS.";
	}
	if (READ_METHODS.has(request.method.toUpperCase())) return;
	const site = request.headers.get("sec-fetch-site");
	const origin = request.headers.get("origin");
	if ((site !== null && site !== "same-origin") || (origin !== null && origin !== subscriptionRequestOrigin(request))) {
		return "Cross-site requests to the LearnHarness API are not allowed.";
	}
}
