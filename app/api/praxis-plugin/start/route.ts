import { browserOnlyMode, requestDeviceToken } from "@/src/server/desktop-access";

export function GET(request: Request) {
	const url = new URL(request.url);
	const query = new URLSearchParams({ chat: url.searchParams.get("chat") ?? "" });
	const headers = new Headers({ location: `host?${query}`, "cache-control": "no-store" });
	if (!browserOnlyMode()) {
		// The proxy authenticated the device. The default cookie path includes the reverse-proxy prefix.
		const token = requestDeviceToken(request.headers)!;
		const secure = url.protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
		headers.set("set-cookie", `praxis-plugin-device=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`);
	}
	return new Response(null, { status: 303, headers });
}
