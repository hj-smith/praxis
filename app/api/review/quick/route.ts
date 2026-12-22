import { quickReviewResponse } from "@/src/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function GET(request: Request) {
	return quickReviewResponse(request, "GET");
}

export function POST(request: Request) {
	return quickReviewResponse(request, "POST");
}
