import { weeklyReviewResponse } from "@/src/server";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export function GET(req: Request) { return weeklyReviewResponse(req); }
