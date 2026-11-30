import { recall, recallResponse } from "@/src/server/recall";

export const runtime = "nodejs";

export async function GET(request: Request) {
	const params = new URL(request.url).searchParams;
	return recallResponse(() => recall(params.get("q") ?? "", {
		limit: Number(params.get("limit") ?? 6), deep: params.get("deep") === "true",
	}));
}
