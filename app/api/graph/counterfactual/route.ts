import { counterfactualResponse } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
	return counterfactualResponse(req);
}

export async function POST(req: Request): Promise<Response> {
	return counterfactualResponse(req);
}
