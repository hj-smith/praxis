import { isomorphismResponse } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
	return isomorphismResponse(req);
}

export async function POST(req: Request): Promise<Response> {
	return isomorphismResponse(req);
}
