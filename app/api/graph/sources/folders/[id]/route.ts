import { deleteFolderWithSessions, trashFolderWithSessions, SourceDeletionError } from "@/src/server/source-deletion";
import type { ChatDeleteMode } from "@/src/core/graph-deletion";

export const dynamic = "force-dynamic";

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const query = new URL(request.url).searchParams;
	try {
		const result = query.get("purge") === "1"
			? deleteFolderWithSessions(id, (query.get("mode") ?? "preserve-graph") as ChatDeleteMode)
			: trashFolderWithSessions(id);
		return Response.json({ ok: true, ...result });
	} catch (error) {
		if (error instanceof SourceDeletionError) return Response.json({ error: error.message, code: error.code }, { status: error.status });
		return Response.json({ error: "未能完成文件夹删除。", code: "error" }, { status: 500 });
	}
}
