import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Scope } from "./token-store.ts";
import { captureSchema, teachingFlagSchema, type InboxItem, type TeachingTicket } from "../src/core/capture.ts";
import type { RecallResult } from "../src/core/recall.ts";

export const CAPTURE_TOOL_SCOPES: Readonly<Record<string, Scope>> = Object.freeze({ capture: "review", flag_for_teaching: "review" });
export interface CaptureDependencies {
	owner?: () => string;
	request: (pathname: string, init: RequestInit) => Promise<Response>;
}

class CaptureFailure extends Error {
	constructor(message: string, readonly status: number, readonly code: string, readonly unconfirmed = false) { super(message); }
}

function errorMessage(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const cause = error.cause;
	return cause instanceof Error ? `${error.message}（${cause.message}）` : error.message;
}

function transportFailure(error: unknown): CaptureFailure {
	const info = error as { code?: string; cause?: { code?: string } } | null;
	const code = info?.code ?? info?.cause?.code;
	if (code === "LH_OFFLINE" || code === "ECONNREFUSED" || code === "ENOTFOUND") {
		return new CaptureFailure(errorMessage(error), 503, code);
	}
	const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError" || code === "ETIMEDOUT");
	return new CaptureFailure(errorMessage(error), timeout ? 504 : 502, code ?? (timeout ? "request_timeout" : "connection_lost"), true);
}

function nextAction(failure: CaptureFailure, eventId?: string): string {
	if (failure.unconfirmed) return eventId ? "结果尚未确认，请使用相同的事件编号重试。" : "结果尚未确认，请先检查收件箱或待学列表，再决定是否重试。";
	if (/ENOSPC/.test(failure.message) || failure.code === "ENOSPC" || failure.code === "disk_low" || failure.status === 507) return "请释放存储空间后再试。";
	if (failure.code === "event_conflict") return "这次内容有变化，请使用新的事件编号。";
	if (failure.code === "LH_OFFLINE" || failure.code === "ECONNREFUSED" || failure.code === "ENOTFOUND") return "请检查电脑上的 LearnHarness 是否已启动并可连接。";
	if (failure.status === 413) return "此上传入口拒绝了请求大小，请检查上传入口的限制。";
	if (failure.status === 400 || failure.status === 404 || failure.status === 415) return "请按错误原因修正输入后再试。";
	if (failure.status === 401 || failure.status === 403) return "请核对手机端的连接权限。";
	if (failure.status === 503) return "请稍后再试。";
	return "请按错误原因处理后再试。";
}

export function registerCaptureTools(server: McpServer, deps: CaptureDependencies) {
	const result = (spoken: string, data: Record<string, unknown>, isError = false) => ({ content: [{ type: "text" as const, text: JSON.stringify({ spoken, data }) }], structuredContent: { spoken, data }, ...(isError ? { isError: true } : {}) });
	const failureResult = (operation: "capture" | "flag", eventId: string | undefined, error: unknown) => {
		const failure = error instanceof CaptureFailure ? error : new CaptureFailure(errorMessage(error), 500, `${operation}_failed`);
		const guidance = nextAction(failure, eventId);
		const label = operation === "capture" ? "保存" : "标记";
		return result(`${label}${failure.unconfirmed ? "未确认" : "失败"}：${failure.message}。${guidance}`, {
			error: failure.message, http_status: failure.status, code: failure.code, guidance,
		}, true);
	};

	const post = async <T>(pathname: string, body: unknown, attachment = false): Promise<T> => {
		const request: RequestInit = {
			method: "POST", headers: { "Content-Type": "application/json", "x-lh-capture-owner": deps.owner?.() ?? "local" },
			body: JSON.stringify(body), ...(attachment ? {} : { signal: AbortSignal.timeout(2600) }),
		};
		let response: Response;
		try { response = await deps.request(pathname, request); }
		catch (error) { throw transportFailure(error); }
		let text: string;
		try { text = await response.text(); }
		catch (error) {
			if (response.ok) throw new CaptureFailure(errorMessage(error), 502, "response_lost", true);
			throw new CaptureFailure(`HTTP ${response.status}（${errorMessage(error)}）`, response.status, "upstream_error", response.status === 504);
		}
		let payload: { error?: string; data?: { code?: string; error?: string } | T } | null = null;
		try { payload = JSON.parse(text); } catch (error) {
			if (response.ok) throw new CaptureFailure(errorMessage(error), 502, "response_unreadable", true);
		}
		if (!response.ok) {
			const detail = payload?.data as { code?: string; error?: string } | undefined;
			throw new CaptureFailure(payload?.error ?? detail?.error ?? (text || `HTTP ${response.status}`),
				response.status, detail?.code ?? "upstream_error", response.status === 504 || response.status === 408);
		}
		if (!payload?.data) throw new CaptureFailure("收件接口未返回保存结果", 502, "response_unreadable", true);
		return payload.data as T;
	};

	server.registerTool("capture", {
		title: "Capture a note, shared URL or file",
		description: "Save the learner's words for later teaching. URLs are stored without fetching, with fetch_status=pending. Optional attachment={filename,mime,base64}. Supply event_id so an unconfirmed request can be retried safely. Review scope. Returns related propositions when recall is available.",
		inputSchema: captureSchema,
	}, async input => {
		try {
			const deadline = Date.now() + 2650;
			const item = await post<InboxItem>("/api/inbox", input, !!input.attachment);
			let related: RecallResult[] = [];
			const query = [input.text, input.title, input.context].filter(Boolean).join(" ");
			const recallBudget = Math.min(1500, deadline - Date.now());
			if (query.trim() && recallBudget > 100) {
				try {
					const response = await deps.request(`/api/recall?q=${encodeURIComponent(query)}&limit=6`, { signal: AbortSignal.timeout(recallBudget) });
					if (response.ok) related = (await response.json() as RecallResult[]).filter(item => item.kind === "proposition");
				} catch { /* Saving succeeds even when recall is unavailable. */ }
			}
			return result("已保存到学习收件箱。", { inbox_id: item.inbox_id, item, related_propositions: related });
		} catch (error) { return failureResult("capture", input.event_id, error); }
	});
	server.registerTool("flag_for_teaching", {
		title: "Flag propositions for teaching",
		description: "Put propositions into needsTeaching with the learner's own words as evidence and severity low/medium/high. Use event_id for safe retries. Review scope.",
		inputSchema: teachingFlagSchema,
	}, async input => {
		try {
			const ticket = await post<TeachingTicket>("/api/review/flag", input);
			return result("已标记为需要教学。", { ticket_id: ticket.ticket_id });
		} catch (error) { return failureResult("flag", input.event_id, error); }
	});
}
