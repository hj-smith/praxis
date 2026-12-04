import { revokeDevice } from "../../../../../src/server/device-pairing.ts";
import { desktopPairingRefusal, json } from "../../_http.ts";

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const refusal = desktopPairingRefusal(request);
	if (refusal) return refusal;
	const { id } = await params;
	const device = revokeDevice(id);
	return device ? json({ device }) : json({ error: "Device not found." }, 404);
}
