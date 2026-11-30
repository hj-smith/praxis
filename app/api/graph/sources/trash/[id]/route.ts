import { emit } from "@/src/core";
import { purgeSourceTrashEntry } from "@/src/server/source-deletion";

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const result = purgeSourceTrashEntry(id);
	if (!result) return Response.json({ error: "回收站里没有这批资料。" }, { status: 404 });
	emit("sources-changed", {});
	emit("chats-changed", {});
	emit("activity-changed", {});
	return Response.json(result);
}
