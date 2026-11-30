import { restoreGraphTrashEntry } from "@/src/server";

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const receipt = restoreGraphTrashEntry(id);
	return receipt ? Response.json(receipt) : Response.json({ error: "No such graph trash entry" }, { status: 404 });
}
