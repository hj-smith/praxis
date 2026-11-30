import { deleteGraphNode, deleteWord, graphRevision } from "@/src/server";
import { readNotebook } from "@/src/server/language-notebook.ts";

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (readNotebook().entries.some((entry) => entry.id === id)) {
		const outcome = deleteWord(id);
		if (!outcome.ok) return Response.json({ error: outcome.error }, { status: outcome.status });
		return Response.json({ graphRevision: graphRevision() });
	}
	const outcome = deleteGraphNode(id);
	if (!outcome.ok) {
		return Response.json({ error: outcome.error, code: outcome.code }, { status: outcome.status });
	}
	return Response.json({ stats: outcome.stats, graphRevision: outcome.graphRevision });
}
