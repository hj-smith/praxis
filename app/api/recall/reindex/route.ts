import { reindexRecall } from "@/src/server";

export const runtime = "nodejs";

export async function POST() {
	const index = await reindexRecall();
	return Response.json({ builtAt: index.builtAt, documents: index.documents.length, skipped: index.skipped });
}
