import { deleteWord, updateWord } from "@/src/server";
export const runtime = "nodejs";
type Params = { params: Promise<{ id: string }> };
export async function PATCH(request: Request, { params }: Params) {
	const entry = updateWord((await params).id, await request.json());
	return entry ? Response.json({ entry }) : Response.json({ error: "No such word" }, { status: 404 });
}
export async function DELETE(_request: Request, { params }: Params) {
	const result = deleteWord((await params).id);
	return result.ok ? Response.json(result) : Response.json({ error: result.error }, { status: result.status });
}
