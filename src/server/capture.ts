import { captureStore, CaptureError } from "../store/capture.ts";
import { MAX_CAPTURE_BODY_BYTES, type CaptureInput, type TeachingFlagInput } from "../core/capture.ts";
import { teachingTicketEvidence } from "../core/teaching-ticket-evidence.ts";
import type { GraphNode } from "../core/contracts/graph.ts";
import type { ReviewEvent } from "../core/review.ts";
import { collectReviewEvents } from "../core/review.ts";
import { stores } from "./stores.ts";
import { learningCardSummaries } from "./inbox-research.ts";
import { storeFileErrorResponse } from "../store/read-file.ts";

/** Teaching flags retain their existing request size limit. */
async function readFlagBody(req: Request): Promise<unknown> {
	if (Number(req.headers.get("content-length")) > MAX_CAPTURE_BODY_BYTES) throw new CaptureError("Request too large", 413);
	const reader = req.body?.getReader();
	const chunks: Uint8Array[] = [];
	let length = 0;
	if (reader) {
		try {
			for (;;) {
				const { value, done } = await reader.read(); if (done) break;
				length += value.length;
				if (length > MAX_CAPTURE_BODY_BYTES) { await reader.cancel(); throw new CaptureError("Request too large", 413); }
				chunks.push(value);
			}
		} finally { reader.releaseLock(); }
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function captureRequest(req: Request, operation: "capture" | "flag", schedule?: () => unknown, store = captureStore) {
	try {
		const body = operation === "capture" ? await req.json() : await readFlagBody(req);
		const owner = req.headers.get("x-lh-capture-owner") ?? "local";
		const data = operation === "capture" ? store.capture(body as CaptureInput, owner)
			: store.flag(body as TeachingFlagInput, new Set(stores.graphStore.readNodes().map(node => node.id)), owner);
		if (operation === "capture") {
			if (schedule) schedule();
			else void import("./inbox-organizer.ts").then(module => module.scheduleInboxOrganization()).catch(() => {});
		}
		return Response.json({ spoken: operation === "capture" ? "已保存到学习收件箱。" : "已标记为需要教学。", data });
	} catch (error) {
		const status = error instanceof CaptureError ? error.status : error instanceof SyntaxError ? 400 : 500;
		if (operation === "flag") {
			const message = error instanceof Error ? error.message : String(error);
			return Response.json({
				error: message,
				spoken: "保存失败，请检查输入后重试。",
				data: { code: error instanceof CaptureError ? error.code : "capture_failed", error: message },
			}, { status: storeFileErrorResponse(error)?.status ?? status });
		}
		const message = error instanceof Error ? error.message : String(error);
		return Response.json({
			error: message,
			spoken: `保存失败。${message}`,
			data: { code: error instanceof CaptureError ? error.code : "capture_failed", error: message },
		}, { status });
	}
}
export function reconcileTeachingTickets(nodes = stores.graphStore.readNodes(), chats = stores.chatStore.listChats().flatMap(summary => { const chat = stores.chatStore.getChat(summary.id); return chat ? [chat] : []; }), events?: ReviewEvent[], now = Date.now()) {
 captureStore.reconcile(teachingTicketEvidence(nodes, chats, events ?? collectReviewEvents(nodes as GraphNode[], chats)), now);
}
export const teachingPriorities = () => { reconcileTeachingTickets(); const priorities = { ...captureStore.readPriorities(), clusters: captureStore.readOrganization().clusters }; return { ...priorities, card_summaries: learningCardSummaries(priorities) }; };
