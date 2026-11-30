import { deleteFolderWithSessions, trashFolderWithSessions, SourceDeletionError } from "@/src/server/source-deletion";
import type { ChatDeleteMode } from "@/src/core/graph-deletion";
import { storeFileErrorResponse } from "@/src/store/read-file";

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
		return storeFileErrorResponse(error) ?? Response.json({ error: error instanceof Error ? error.message : String(error), code: "error" }, { status: 500 });
	}
}
