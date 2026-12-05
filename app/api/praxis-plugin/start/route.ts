import { requestDeviceToken } from "@/src/server/desktop-access";

export function GET(request: Request) {
	// The proxy authenticates the initial request. The browser's default cookie
	// path is the start URL's directory, including any reverse-proxy prefix.
	const token = requestDeviceToken(request.headers)!;
	const url = new URL(request.url);
	const secure = url.protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
	const query = new URLSearchParams({ chat: url.searchParams.get("chat") ?? "" });
	return new Response(null, { status: 303, headers: {
		location: `host?${query}`,
		"set-cookie": `praxis-plugin-device=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`,
		"cache-control": "no-store",
	} });
}
