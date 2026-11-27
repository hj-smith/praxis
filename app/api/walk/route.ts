import { audioWalkOverviewResponse, audioWalkPostResponse } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
	return audioWalkOverviewResponse(req);
}

export async function POST(req: Request): Promise<Response> {
	return audioWalkPostResponse(req);
}
