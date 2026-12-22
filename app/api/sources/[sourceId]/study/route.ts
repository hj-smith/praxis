import { graphSourceStudy } from "@/src/server/source-study";
import { pregenerateQuickCards, storeFileErrorResponse } from "@/src/server";
import { sourceStudyPrefsStore } from "@/src/store/source-study-prefs";

const actions = new Set(["park_chapter", "unpark_chapter", "park_node", "unpark_node", "enqueue_quick_review"]);

export async function GET(request: Request, { params }: { params: Promise<{ sourceId: string }> }) {
	try {
		const { sourceId } = await params;
		const locale = new URL(request.url).searchParams.get("locale");
		const study = await graphSourceStudy(sourceId, Date.now(), locale, request.headers.get("accept-language"));
		return study ? Response.json(study) : Response.json({ error: "找不到这份资料。" }, { status: 404 });
	} catch (error) {
		return storeFileErrorResponse(error) ?? Response.json({ error: "资料学习进度读取失败。" }, { status: 500 });
	}
}

export async function POST(request: Request, { params }: { params: Promise<{ sourceId: string }> }) {
	try {
		const { sourceId } = await params;
		const body = await request.json().catch(() => null) as { action?: unknown; chapterId?: unknown; nodeId?: unknown } | null;
		const action = body?.action;
		const id = typeof body?.chapterId === "string" ? body.chapterId : typeof body?.nodeId === "string" ? body.nodeId : "";
		if (typeof action !== "string" || !actions.has(action) || !id) {
			return Response.json({ error: "资料学习操作无法识别。" }, { status: 400 });
		}
		if (action === "enqueue_quick_review") {
			const prefs = sourceStudyPrefsStore.update(sourceId, "unpark_node", id);
			void pregenerateQuickCards([id]).catch((error) => {
				console.warn("[source-study] quick card pregen failed:", error instanceof Error ? error.message : String(error));
			});
			return Response.json({ ok: true, parkedChapterIds: prefs.parkedChapterIds, parkedNodeIds: prefs.parkedNodeIds });
		}
		const prefs = sourceStudyPrefsStore.update(sourceId, action as "park_chapter" | "unpark_chapter" | "park_node" | "unpark_node", id);
		return Response.json({ ok: true, parkedChapterIds: prefs.parkedChapterIds, parkedNodeIds: prefs.parkedNodeIds });
	} catch (error) {
		return storeFileErrorResponse(error) ?? Response.json({ error: "资料学习操作失败。" }, { status: 500 });
	}
}
