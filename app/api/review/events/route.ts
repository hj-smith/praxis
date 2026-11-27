import { companionReviewResponse } from "@/src/server";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export function POST(request: Request) { return companionReviewResponse(request, "events"); }
