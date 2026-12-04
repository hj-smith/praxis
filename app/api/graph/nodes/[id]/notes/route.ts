import { graphNoteInput, graphNotes } from "@/src/server";

type Context = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Context) {
	return Response.json(graphNotes.get((await params).id));
}

export async function PUT(request: Request, { params }: Context) {
	const parsed = graphNoteInput.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return Response.json({ error: "Invalid graph note" }, { status: 400 });
	return Response.json(graphNotes.put((await params).id, parsed.data));
}

export async function DELETE(_request: Request, { params }: Context) {
	graphNotes.delete((await params).id);
	return new Response(null, { status: 204 });
}
