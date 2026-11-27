import { microLabGetResponse, microLabPostResponse } from "@/src/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: Request): Promise<Response> {
	return microLabGetResponse(req);
}

export async function POST(req: Request): Promise<Response> {
	return microLabPostResponse(req);
}
