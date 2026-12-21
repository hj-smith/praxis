import { deleteGraphNode, deleteWord, graphNodeDetail, graphRevision, readNotebook, refactorGraph } from "@/src/server";
import { graphEdit, GraphRefactorError } from "@/src/core";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	try {
		const locale = new URL(req.url).searchParams.get("locale");
		const detail = graphNodeDetail(id, locale, req.headers.get("accept-language"));
		return detail ? Response.json(detail) : Response.json({ error: "No such node", code: "not_found" }, { status: 404 });
	} catch (error) {
		return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
	}
}

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const body: unknown = await req.json().catch(() => null);
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return Response.json({ error: "Invalid node edit" }, { status: 400 });
	}
	const edit = graphEdit.safeParse({ ...body, kind: "edit", id });
	if (!edit.success) return Response.json({ error: edit.error.issues[0]?.message }, { status: 400 });
	try {
		return Response.json(refactorGraph([edit.data]));
	} catch (error) {
		if (error instanceof GraphRefactorError) return Response.json({ error: error.message }, { status: error.status });
		throw error;
	}
}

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
