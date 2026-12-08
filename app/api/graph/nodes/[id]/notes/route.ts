import { graphNoteInput, graphNotes } from "@/src/server";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
	const { id } = await params;
	if (new URL(request.url).searchParams.get("view") === "trash") return Response.json(graphNotes.trash(id));
	return Response.json(graphNotes.get(id));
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

export async function POST(request: Request, { params }: Context) {
	const trashId = new URL(request.url).searchParams.get("restore");
	if (!trashId) return Response.json({ error: "缺少批注回收记录编号" }, { status: 400 });
	const note = graphNotes.restore((await params).id, trashId);
	return note ? Response.json(note) : Response.json({ error: "回收站中没有这条批注" }, { status: 404 });
}
