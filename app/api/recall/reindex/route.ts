import { reindexRecall, recallResponse } from "@/src/server/recall";

export const runtime = "nodejs";

export async function POST() {
	return recallResponse(async () => {
		const index = await reindexRecall();
		return { builtAt: index.builtAt, documents: index.documents.length, skipped: index.skipped };
	});
}
