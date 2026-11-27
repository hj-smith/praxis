import { captureRequest } from "@/src/server";
export const runtime = "nodejs";
export function POST(req: Request) { return captureRequest(req, "flag"); }
