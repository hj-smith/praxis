import { phoneSyncResponse } from "@/src/server/device-sync";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export function POST(request: Request) { return phoneSyncResponse(request); }
