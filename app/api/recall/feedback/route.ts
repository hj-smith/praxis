import { recordRecallFeedback, recallResponse } from "@/src/server/recall";

export const runtime = "nodejs";

export async function POST(request: Request) {
	let body: { id: string };
	try { body = await request.json(); }
	catch (error) { return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 }); }
	return recallResponse(async () => {
		await recordRecallFeedback(body.id);
		return { ok: true };
	});
}
