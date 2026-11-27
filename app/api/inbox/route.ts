import { captureRequest, teachingPriorities } from "@/src/server";
import { safeTeachingPriorities } from "@/src/core";
export const runtime = "nodejs";
export function GET(req: Request) { return Response.json({ spoken: "学习收件箱。", data: safeTeachingPriorities(teachingPriorities(), new URL(req.url).searchParams.get("cluster_id") ?? undefined) }); }
export function POST(req: Request) { return captureRequest(req, "capture"); }
