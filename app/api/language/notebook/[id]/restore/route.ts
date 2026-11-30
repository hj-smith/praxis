import { notebookFailure, restoreWord } from "@/src/server/language-notebook";
export const runtime = "nodejs";
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
	try {
		const entry = restoreWord((await params).id);
		return entry ? Response.json({ entry }) : Response.json({ error: "No such word" }, { status: 404 });
	} catch (error) { return notebookFailure(error); }
}
