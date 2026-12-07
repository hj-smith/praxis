import { REMOTE_ACCESS_PORT_RANGE } from "../../../../src/core/settings.ts";
import { configureRemoteAccess, getRemoteAccessView } from "../../../../src/server/remote-access-control.ts";
import { desktopPairingRefusal, json } from "../_http.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
	const refusal = desktopPairingRefusal(request);
	if (refusal) return refusal;
	const rawPort = new URL(request.url).searchParams.get("port");
	const port = rawPort ? Number(rawPort) : undefined;
	const validPort = port !== undefined && Number.isInteger(port) && port >= REMOTE_ACCESS_PORT_RANGE[0] && port <= REMOTE_ACCESS_PORT_RANGE[1]
		? port : undefined;
	return json(await getRemoteAccessView(validPort));
}

export async function POST(request: Request) {
	const refusal = desktopPairingRefusal(request);
	if (refusal) return refusal;
	const body = (await request.json().catch(() => null)) as { enabled?: unknown; port?: unknown } | null;
	if (!body || typeof body.enabled !== "boolean") {
		return json({ error: "enabled must be a boolean." }, 400);
	}
	let port: number | undefined;
	if (body.port !== undefined) {
		if (typeof body.port !== "number" || !Number.isInteger(body.port)
			|| body.port < REMOTE_ACCESS_PORT_RANGE[0] || body.port > REMOTE_ACCESS_PORT_RANGE[1]) {
			return json({ error: `端口必须是 ${REMOTE_ACCESS_PORT_RANGE[0]}–${REMOTE_ACCESS_PORT_RANGE[1]} 的整数。` }, 400);
		}
		port = body.port;
	}
	return json(await configureRemoteAccess({ enabled: body.enabled, port }));
}
