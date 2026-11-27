import { translateThinkingResponse } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
	return translateThinkingResponse(req);
}
