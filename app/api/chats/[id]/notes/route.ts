import { z } from "zod";
import { InvalidSessionNoteIdError, readSessionNote, writeSessionNote } from "@/src/store/session-notes";

const putNoteSchema = z.object({
	content: z.string().max(1_000_000),
});

function errorResponse(error: unknown): Response {
	if (error instanceof InvalidSessionNoteIdError) {
		return Response.json({ error: error.message }, { status: 400 });
	}
	if (error instanceof SyntaxError || error instanceof z.ZodError) {
		return Response.json({ error: error.message }, { status: 400 });
	}
	return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
}

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	try {
		const note = readSessionNote(id);
		return Response.json(note);
	} catch (error) {
		return errorResponse(error);
	}
}

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	try {
		const parsed = putNoteSchema.parse(await req.json());
		const note = writeSessionNote(id, parsed.content);
		return Response.json(note);
	} catch (error) {
		return errorResponse(error);
	}
}
