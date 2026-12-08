import { requestDeviceToken } from "@/src/server/desktop-access";
import { pluginDeviceCookie } from "../_cookie";

export function GET(request: Request) {
	const token = requestDeviceToken(request.headers)!;
	const url = new URL(request.url);
	const query = new URLSearchParams({ chat: url.searchParams.get("chat") ?? "" });
	return new Response(null, { status: 303, headers: {
		location: `/api/praxis-plugin/host?${query}`,
		"set-cookie": pluginDeviceCookie(request, token),
		"cache-control": "no-store",
	} });
}
