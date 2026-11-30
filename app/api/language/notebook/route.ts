import { notebookFailure, notebookView, saveWord } from "@/src/server/language-notebook";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** The word notebook (ZX-07): saved words are review items. */
export function GET() {
	try { return Response.json(notebookView()); }
	catch (error) { return notebookFailure(error); }
}
export async function POST(request: Request) {
	try { return Response.json({ entry: saveWord(await request.json()) }); }
	catch (error) { return notebookFailure(error); }
}
