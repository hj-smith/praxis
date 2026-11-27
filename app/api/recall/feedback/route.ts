import { recordRecallFeedback } from "@/src/server";

export const runtime = "nodejs";

export async function POST(request: Request) {
	const { id } = await request.json();
	await recordRecallFeedback(id);
	return Response.json({ ok: true });
}
