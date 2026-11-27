import { sceneTurnResponse } from "@/src/server";

export const runtime = "nodejs";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	return sceneTurnResponse(id, req);
}
