import { browserOnlyMode, desktopAPIAuthorized, devicePairingAvailable, subscriptionRequestOrigin } from "../../../src/server/desktop-access.ts";
import { PairingError } from "../../../src/server/device-pairing.ts";

export function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
	return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

export function desktopPairingRefusal(request: Request): Response | undefined {
	const origin = subscriptionRequestOrigin(request);
	const local = origin && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname);
	if (!devicePairingAvailable() || !desktopAPIAuthorized(request.headers) || (browserOnlyMode() && !local)) {
		return json({ error: "Device pairing management requires the trusted Praxis window." }, 403);
	}
}

export function pairingResponse(run: () => unknown): Response {
	try {
		return json(run());
	} catch (error) {
		if (!(error instanceof PairingError)) throw error;
		return json({ error: error.message }, error.status, error.status === 429 ? { "Retry-After": "60" } : {});
	}
}
