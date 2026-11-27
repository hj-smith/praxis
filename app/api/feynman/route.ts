import { feynmanResponse } from "@/src/server";

export async function POST(req: Request): Promise<Response> {
	return feynmanResponse(req);
}
