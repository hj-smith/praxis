import { companionReviewResponse } from "@/src/server";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export async function PATCH(request: Request, { params }: { params: Promise<{ eventId: string }> }) {
	return companionReviewResponse(request, await params);
}
