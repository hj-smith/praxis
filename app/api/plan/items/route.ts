import { updatePlanItemRequest } from "@/src/server";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export function POST(req: Request) { return updatePlanItemRequest(req); }
