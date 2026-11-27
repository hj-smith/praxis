import { createHash } from "node:crypto";
import type { CaptureByteBudget } from "./capture-budget.ts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Scope } from "./token-store.ts";
import { captureSchema, teachingFlagSchema, type InboxItem, type TeachingTicket } from "../src/core/capture.ts";
import type { RecallResult } from "../src/core/recall.ts";

export const CAPTURE_TOOL_SCOPES: Readonly<Record<string, Scope>> = Object.freeze({ capture: "review", flag_for_teaching: "review" });
export interface CaptureDependencies {
	owner?: () => string;
	budget?: CaptureByteBudget;
	request: (pathname: string, init: RequestInit) => Promise<Response>;
}
async function bounded<T>(work: Promise<T>, milliseconds: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout>;
	try { return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Request timed out; retry with the same event_id")), milliseconds); })]); }
	finally { clearTimeout(timer!); }
}
export function registerCaptureTools(server: McpServer, deps: CaptureDependencies) {
	const result = (spoken: string, data: Record<string, unknown>, isError = false) => ({ content: [{ type: "text" as const, text: JSON.stringify({ spoken, data }) }], structuredContent: { spoken, data }, ...(isError ? { isError: true } : {}) });
	const post = async <T>(pathname: string, body: unknown) => {
		const response = await deps.request(pathname, { method: "POST", headers: { "Content-Type": "application/json", "x-lh-capture-owner": deps.owner?.() ?? "local" }, body: JSON.stringify(body), signal: AbortSignal.timeout(2600) });
		if (!response.ok) { const detail = await response.json().catch(() => ({})) as { data?: { code?: string } }; throw Object.assign(new Error(`Capture request failed (${response.status})`), { status: response.status, code: detail.data?.code }); }
		return (await response.json() as { data: T }).data;
	};
	server.registerTool("capture", {
		title: "Capture a note, shared URL or file",
		description: "Save the learner's words for later teaching. URLs are stored without fetching, with fetch_status=pending. Optional attachment={filename,mime,base64}, maximum 10 MiB decoded; jpeg/png/heic/webp/pdf/docx/txt/md only. Use event_id for safe retries. Review scope. Returns promptly, with related propositions when recall is available.",
		inputSchema: captureSchema,
	}, async input => {
		try {
			return await bounded((async () => {
				const deadline = Date.now() + 2650;
				let refund: (() => void) | undefined;
				if (input.attachment) {
					const bytes = Buffer.from(input.attachment.base64, "base64").length;
					refund = deps.budget?.reserve(deps.owner?.() ?? "local", bytes, input.event_id, createHash("sha256").update(JSON.stringify(input)).digest("hex"));
				}
				let item: InboxItem;
				try { item = await post<InboxItem>("/api/inbox", input); }
				catch (error) {
					const status = (error as { status?: number }).status;
					if (status && ((status >= 400 && status < 500) || status === 507)) refund?.();
					throw error;
				}
				let related: RecallResult[] = [];
				const query = [input.text, input.title, input.context].filter(Boolean).join(" ");
				const recallBudget = Math.min(1500, deadline - Date.now());
				if (query.trim() && recallBudget > 100) {
					try {
						related = await bounded((async () => {
							const response = await deps.request(`/api/recall?q=${encodeURIComponent(query)}&limit=6`, { signal: AbortSignal.timeout(recallBudget) });
							return response.ok ? (await response.json() as RecallResult[]).filter(item => item.kind === "proposition") : [];
						})(), recallBudget);
					} catch { /* Saving succeeds even when recall is unavailable. */ }
				}
				return result("已保存到学习收件箱。", { inbox_id: item.inbox_id, item, related_propositions: related });
			})(), 2750);
		} catch (error) { return result("保存未确认，请使用相同的事件编号重试。", { error: "Capture failed or timed out; retry with the same event_id", http_status: (error as { status?: number }).status ?? 504, code: (error as { code?: string }).code ?? (error as { cause?: string }).cause ?? "capture_failed" }, true); }
	});
	server.registerTool("flag_for_teaching", {
		title: "Flag propositions for teaching",
		description: "Put propositions into needsTeaching with the learner's own words as evidence and severity low/medium/high. Use event_id for safe retries. Review scope.",
		inputSchema: teachingFlagSchema,
	}, async input => {
		try {
			const ticket = await bounded(post<TeachingTicket>("/api/review/flag", input), 2750);
			return result("已标记为需要教学。", { ticket_id: ticket.ticket_id });
		} catch (error) { return result("标记未确认，请使用相同的事件编号重试。", { error: "Flag failed or timed out; retry with the same event_id", http_status: (error as { status?: number }).status ?? 504, code: (error as { code?: string }).code ?? (error as { cause?: string }).cause ?? "flag_failed" }, true); }
	});
}
