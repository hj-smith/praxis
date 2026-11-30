import { restoreFolderWithSessions, SourceDeletionError } from "@/src/server/source-deletion";

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	try { return Response.json({ ok: true, ...restoreFolderWithSessions(id) }); }
	catch (error) {
		if (error instanceof SourceDeletionError) return Response.json({ error: error.message, code: error.code }, { status: error.status });
		return Response.json({ error: "未能恢复文件夹。", code: "error" }, { status: 500 });
	}
}
