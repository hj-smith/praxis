import { NextResponse, type NextRequest } from "next/server";
import { apiRequestRefusal, BROWSER_PAIRING_COOKIE, browserOnlyMode, devicePairingAvailable, isPraxisRemote, publicRemotePath, REMOTE_PAIRING_REQUIRED, requestDeviceToken, requestPairedDevice, subscriptionRequestOrigin } from "./src/server/desktop-access.ts";
import { pluginDeviceCookie } from "./app/api/praxis-plugin/_cookie.ts";
import { verifyDeviceToken } from "./src/server/device-pairing.ts";

/** Protects API methods, including SSE and spending/settings routes. The one
 * streamed document route enforces the identical all-method request policy
 * inside its handler, avoiding Next's silently truncated Proxy body clone.
 * Device exchange and ping enforce their own credentials in the handlers.
 * Internal self-HTTP still needs the desktop capability. */
export function proxy(request: NextRequest) {
	const path = request.nextUrl.pathname.replace(/\/$/, "");
	const api = path === "/api" || path.startsWith("/api/");
	const plugin = path.startsWith("/api/praxis-plugin/");
	const pluginAsset = path === "/plugin-loader.js" && (request.method === "GET" || request.method === "HEAD");
	const remote = isPraxisRemote(request.headers);
	const publicRoute = remote && publicRemotePath(path, request.method);
	if (publicRoute && !api) return NextResponse.next();
	if (remote && !publicRoute && !requestPairedDevice(request.headers, BROWSER_PAIRING_COOKIE, ...(plugin || pluginAsset ? ["praxis-plugin-device"] : []))) {
		const headers = { "Cache-Control": "no-store" };
		if (api) return NextResponse.json({ error: REMOTE_PAIRING_REQUIRED }, { status: 401, headers });
		const original = request.nextUrl.pathname + request.nextUrl.search;
		const location = new URL("/connect", request.url);
		location.searchParams.set("next", original);
		return NextResponse.redirect(location, { status: 303, headers });
	}
	if (!api) return NextResponse.next();
	if (plugin) {
		const start = path === "/api/praxis-plugin/start";
		const host = path === "/api/praxis-plugin/host";
		const device = start || host ? requestDeviceToken(request.headers) : undefined;
		const token = start ? device : device ?? request.cookies.get("praxis-plugin-device")?.value;
		const browser = browserOnlyMode();
		const site = request.headers.get("sec-fetch-site");
		const sameOrigin = site === "same-origin" || (site === null && request.headers.get("origin") === subscriptionRequestOrigin(request));
		const allowedMethod = request.method === "GET" || (!start && request.method === "POST") ||
			(request.method === "PUT" && /^\/api\/praxis-plugin\/[^/]+$/.test(path));
		const allowed = remote
			? (start ? Boolean(device && verifyDeviceToken(device)) : true) && (request.method === "GET" || sameOrigin)
			: browser
			? !start && !apiRequestRefusal(request)
			: devicePairingAvailable() && token && verifyDeviceToken(token) && (request.method === "GET" || sameOrigin);
		if (allowedMethod && allowed) {
			const headers = new Headers(request.headers);
			const locale = host ? request.nextUrl.searchParams.get("locale") : null;
			const theme = host ? request.nextUrl.searchParams.get("theme") : null;
			headers.set("x-praxis-plugin-host", host ? "1" : "0");
			headers.delete("x-praxis-plugin-locale");
			headers.delete("x-praxis-plugin-theme");
			if (locale === "en" || locale === "zh-CN") headers.set("x-praxis-plugin-locale", locale);
			if (theme === "dark" || theme === "light") headers.set("x-praxis-plugin-theme", theme);
			const response = NextResponse.next({ request: { headers } });
			if (host && device && (!browser || remote)) response.headers.set("set-cookie", pluginDeviceCookie(request, device));
			return response;
		}
		return NextResponse.json({ error: "需要重新连接电脑后打开插件。" }, { status: 403, headers: { "Cache-Control": "no-store" } });
	}
	const refusal = apiRequestRefusal(request);
	if (refusal) {
		return NextResponse.json(
			{ error: refusal },
			{ status: 403, headers: { "Cache-Control": "no-store" } },
		);
	}
	return NextResponse.next();
}

export const config = {
	// The streamed document endpoint checks access in its handler.
	matcher: ["/api", "/api/((?!plugins/[^/]+/documents/markdown/?$).*)", "/((?!api(?:/|$)).*)"],
};
