import { getComprehensibleStory } from "@/src/server";

export const runtime = "nodejs";

export async function POST(request: Request) {
	try {
		return Response.json(await getComprehensibleStory(await request.json()));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return Response.json({ spoken: message, data: { error: message } }, { status: 503 });
	}
}
