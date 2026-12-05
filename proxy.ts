import { NextResponse, type NextRequest } from "next/server";
import { apiRequestRefusal, browserOnlyMode, devicePairingAvailable, requestDeviceToken, subscriptionRequestOrigin } from "./src/server/desktop-access.ts";
import { verifyDeviceToken } from "./src/server/device-pairing.ts";

/** Protects API methods, including SSE and spending/settings routes. The one
 * streamed document route enforces the identical all-method request policy
 * inside its handler, avoiding Next's silently truncated Proxy body clone.
 * Device exchange and ping enforce their own credentials in the handlers.
 * Internal self-HTTP still needs the desktop capability. */
export function proxy(request: NextRequest) {
	const path = request.nextUrl.pathname.replace(/\/$/, "");
	if (path.startsWith("/api/praxis-plugin/")) {
		const start = path === "/api/praxis-plugin/start";
		const token = start ? requestDeviceToken(request.headers) : request.cookies.get("praxis-plugin-device")?.value;
		const site = request.headers.get("sec-fetch-site");
		const sameOrigin = site === "same-origin" || (site === null && request.headers.get("origin") === subscriptionRequestOrigin(request));
		const allowedMethod = request.method === "GET" || (!start && request.method === "POST");
		const allowed = browserOnlyMode()
			? !apiRequestRefusal(request)
			: devicePairingAvailable() && token && verifyDeviceToken(token) && (request.method === "GET" || sameOrigin);
		if (allowedMethod && allowed) {
			const headers = new Headers(request.headers);
			headers.set("x-praxis-plugin-host", path === "/api/praxis-plugin/host" ? "1" : "0");
			return NextResponse.next({ request: { headers } });
		}
		return NextResponse.json({ error: "需要重新连接电脑后打开课堂插件。" }, { status: 403, headers: { "Cache-Control": "no-store" } });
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
	// Keep /api itself covered; exempt only the exact streamed endpoint, not
	// the documents subtree or other plugin routes. Must remain static literals.
	matcher: ["/api", "/api/((?!plugins/[^/]+/documents/markdown/?$).*)"],
};
