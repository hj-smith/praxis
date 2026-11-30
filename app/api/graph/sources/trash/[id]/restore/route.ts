import { emit } from "@/src/core";
import { restoreSourceTrashEntry } from "@/src/server/source-deletion";

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const result = restoreSourceTrashEntry(id);
	if (!result) return Response.json({ error: "回收站里没有这批资料。" }, { status: 404 });
	emit("sources-changed", {});
	emit("chats-changed", {});
	return Response.json(result);
}
