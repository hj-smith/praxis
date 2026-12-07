import { getSpeechSetupStatus, handleSpeechSetupAction } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET() {
	return Response.json(await getSpeechSetupStatus(), { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
	const body = (await request.json().catch(() => null)) as { action?: unknown } | null;
	if (!body || !["install", "start", "stop"].includes(String(body.action))) {
		return Response.json({ error: "Invalid speech setup action" }, { status: 400 });
	}
	return Response.json(await handleSpeechSetupAction(body.action), { headers: { "Cache-Control": "no-store" } });
}
