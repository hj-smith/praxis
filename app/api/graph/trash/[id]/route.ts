import { purgeGraphTrashEntry } from "@/src/server";

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const receipt = purgeGraphTrashEntry(id);
	return receipt ? Response.json(receipt) : Response.json({ error: "No such graph trash entry" }, { status: 404 });
}
