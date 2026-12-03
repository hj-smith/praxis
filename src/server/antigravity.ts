import { inspectAntigravityInstallation } from "../agent/antigravity/installation.ts";
import { antigravityEnabled } from "./antigravity-config.ts";
import { initAuthEnv } from "./keys.ts";

export async function antigravityInstallationResponse(
	request: Request,
	inspect = inspectAntigravityInstallation,
	enabled = antigravityEnabled,
): Promise<Response> {
	const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
	if (request.method !== "GET") return Response.json({ error: "Unsupported method." }, { status: 405, headers });
	if (!enabled()) return Response.json({ error: "Antigravity is disabled." }, { status: 403, headers });
	initAuthEnv();
	return Response.json(await inspect(), { headers });
}
