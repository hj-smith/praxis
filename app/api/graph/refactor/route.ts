import { z } from "zod";
import { graphRefactorEdit, GraphRefactorError } from "@/src/core/graph-refactor";
import { refactorGraph, undoGraphRefactor } from "@/src/server";

const request = z.union([
	z.object({ edits: z.array(graphRefactorEdit).min(1) }),
	z.object({ action: z.literal("undo"), mutationId: z.string().optional() }),
]);

export async function POST(req: Request) {
	const input = request.safeParse(await req.json().catch(() => null));
	if (!input.success) return Response.json({ error: input.error.issues[0]?.message }, { status: 400 });
	try {
		const result = "edits" in input.data ? refactorGraph(input.data.edits) : undoGraphRefactor(input.data.mutationId);
		return Response.json(result);
	} catch (error) {
		if (error instanceof GraphRefactorError) return Response.json({ error: error.message }, { status: error.status });
		throw error;
	}
}
