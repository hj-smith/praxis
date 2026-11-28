import { restoreWord } from "@/src/server";
export const runtime = "nodejs";
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
	const entry = restoreWord((await params).id);
	return entry ? Response.json({ entry }) : Response.json({ error: "No such word" }, { status: 404 });
}
