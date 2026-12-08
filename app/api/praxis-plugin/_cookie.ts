import { isPraxisRemote } from "../../../src/server/desktop-access.ts";

export function pluginDeviceCookie(request: Request, token: string): string {
	const secure = isPraxisRemote(request.headers) || new URL(request.url).protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
	// The browser's default cookie path preserves any reverse-proxy prefix.
	return `praxis-plugin-device=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}
