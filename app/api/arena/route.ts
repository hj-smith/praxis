import { arenaResponse } from "@/src/server";

export async function POST(req: Request): Promise<Response> {
	return arenaResponse(req);
}
