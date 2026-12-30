import { submitAsyncJob } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request) {
	return submitAsyncJob(request);
}
