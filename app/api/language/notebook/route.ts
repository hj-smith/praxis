import { notebookView, saveWord } from "@/src/server";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** The word notebook (ZX-07): saved words are review items. */
export function GET() { return Response.json(notebookView()); }
export async function POST(request: Request) {
	return Response.json({ entry: saveWord(await request.json()) });
}
