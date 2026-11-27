import { companionReviewResponse } from "@/src/server";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export function GET(request: Request) { return companionReviewResponse(request, "snapshot"); }
