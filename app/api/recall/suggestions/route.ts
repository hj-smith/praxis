import { recallSuggestions } from "@/src/server";

export const runtime = "nodejs";

export async function GET() {
	return Response.json(await recallSuggestions());
}
