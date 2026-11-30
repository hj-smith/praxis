import { recallStatus, recallResponse } from "@/src/server/recall";

export const runtime = "nodejs";

export async function GET() {
	return recallResponse(recallStatus);
}
