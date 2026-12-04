import { setPairingEnabled } from "../../../../src/server/device-pairing.ts";
import { desktopPairingRefusal, json } from "../_http.ts";

export async function POST(request: Request) {
	const refusal = desktopPairingRefusal(request);
	if (refusal) return refusal;
	const body = await request.json().catch(() => null) as { enabled?: unknown } | null;
	if (typeof body?.enabled !== "boolean") return json({ error: "enabled must be a boolean." }, 400);
	return json(setPairingEnabled(body.enabled));
}
