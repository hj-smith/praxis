import { deleteWord, notebookFailure, updateWord } from "@/src/server/language-notebook";
export const runtime = "nodejs";
type Params = { params: Promise<{ id: string }> };
export async function PATCH(request: Request, { params }: Params) {
	try {
		const entry = updateWord((await params).id, await request.json());
		return entry ? Response.json({ entry }) : Response.json({ error: "No such word" }, { status: 404 });
	} catch (error) { return notebookFailure(error); }
}
export async function DELETE(_request: Request, { params }: Params) {
	try {
		const result = deleteWord((await params).id);
		return result.ok ? Response.json(result) : Response.json({ error: result.error }, { status: result.status });
	} catch (error) { return notebookFailure(error); }
}
