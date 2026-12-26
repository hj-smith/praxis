import { personalGoalsResponse } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(req: Request) {
	return personalGoalsResponse(req, "GET");
}

export function POST(req: Request) {
	return personalGoalsResponse(req, "POST");
}
