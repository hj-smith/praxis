import { desktopAPIAuthorized, devicePairingAvailable } from "../../../src/server/desktop-access.ts";
import { PairingError } from "../../../src/server/device-pairing.ts";

export function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
	return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

export function desktopPairingRefusal(request: Request): Response | undefined {
	if (!devicePairingAvailable() || !desktopAPIAuthorized(request.headers)) {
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
