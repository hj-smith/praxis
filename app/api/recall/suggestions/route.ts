import { recallSuggestions, recallResponse } from "@/src/server/recall";

export const runtime = "nodejs";

export async function GET() {
	return recallResponse(recallSuggestions);
}
