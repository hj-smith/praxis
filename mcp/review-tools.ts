import { LANGUAGE_TOOL_SCOPES } from "./language-tools.ts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { packInput, syncInput, queueInput, recordInput, snapshotInput } from "../src/core/companion-review.ts";

export const REVIEW_TOOL_SCOPES = { ...LANGUAGE_TOOL_SCOPES, learner_snapshot: "read", get_review_queue: "review", record_review: "review", export_offline_pack: "review", sync_events: "review" } as const;
type ReviewTransport = (pathname: string, init?: RequestInit) => Promise<Response>;

/** Registration stays separate from session and voice tools for parallel integration. */
export function registerReviewTools(server: McpServer, request: ReviewTransport) {
	async function invoke(pathname: string, body?: unknown, deadlineMs = 2700): Promise<CallToolResult> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const controller = new AbortController();
		try {
			const result = await Promise.race([
				(async () => {
					const response = await request(pathname, { method: body === undefined ? "GET" : "POST", cache: "no-store", signal: controller.signal,
						...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
					const envelope = await response.json();
					const text = response.ok ? JSON.stringify(envelope) : envelope.error ?? envelope.spoken ?? envelope.data?.error ?? JSON.stringify(envelope);
					return { content: [{ type: "text" as const, text }], structuredContent: envelope, ...(response.ok ? {} : { isError: true }) };
				})(),
				new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error("Review deadline")); }, deadlineMs); }),
			]);
			return result;
		} catch (error) {
			console.error("MCP registerReviewTools.invoke", error instanceof Error ? error.constructor.name : typeof error);
			const message = error instanceof Error ? error.message : String(error);
			return { isError: true, content: [{ type: "text", text: message }], structuredContent: { spoken: message, data: { error: message } } };
		} finally { if (timer) clearTimeout(timer); }
	}
	server.registerTool("learner_snapshot", {
		description: "Fast learner snapshot without opening a session or calling the teacher. Speak only spoken; data contains goals, due counts, fixes, lessons and observed calibration. scope=domain selects non-language propositions; language selects language propositions.",
		inputSchema: snapshotInput.shape, annotations: { readOnlyHint: true },
	}, ({ scope }) => invoke(`/api/review/snapshot?scope=${scope}`));
	server.registerTool("get_review_queue", {
		description: "Build a cheap, persisted question-level review round. IMPORTANT: data contains expected answers, rubric and a hint ladder. NEVER reveal expected answers or rubric before the learner answers; reveal hints only on request, one rung at a time. Speak the round's spoken line, then each prompt_spoken. No teacher or new session. domain is a goal/teaching-session ID; lang is a target-language code. Budget estimates 60 seconds per item. Active pending/running lessons are excluded by default. Facets share the proposition's existing FSRS schedule; no audio is generated.",
		inputSchema: queueInput.shape,
	}, (input) => invoke("/api/review/queue", input));
	server.registerTool("record_review", {
		description: "Record one companion review as source=xueban without calling the teacher or creating a session. Reuse the SAME event_id after a timeout; replay returns the original result. A second event_id for the same queue item returns the first result with duplicate_item=true. Saved queues remain available for later answers. Supply grade, outcome, miss_class and rung from the observed answer. stated_confidence is 0–100 and MUST be omitted unless explicitly stated by the learner; never infer or default it. asr_confidence is 0–1. Supply occurred_at as a valid timestamp; times before queue creation are set to its creation time and future times are set to server now. Returns next_due and recall/confusion/needsTeaching routing; speak spoken.",
		inputSchema: recordInput.shape, annotations: { idempotentHint: true },
	}, (input) => invoke("/api/review/events", input));
 server.registerTool("export_offline_pack", {
  description: "Cache an offline review pack each weekday at 22:00 while the PC is on. days defaults to 2; max_items is per day. Contains expected/rubric: NEVER reveal them before the learner answers. Use only today's plan date, one question at a time, each item once. Grade against expected/rubric after the answer; hints only on request one rung at a time. Stop using after valid_until. No offline new questions, lessons, capture or pronunciation grading. Keep unsynced answers from older packs.",
  inputSchema: packInput.shape,
 }, input => invoke("/api/review/pack", input, 20000));
 server.registerTool("sync_events", {
  description: "Sync queued offline answers before any other work on reconnect. Generate event_id and occurred_at when answering; retain answers until accepted or duplicates. Retry identical batches safely after timeout. Times before pack creation are set to its creation time and future times are set to server now. no_interval_change is an accepted subset already reviewed on PC, recorded without changing FSRS. Keep rejected answers and report reasons. Expired packs' real answers are accepted. stated_confidence must be omitted unless stated by learner. Speak spoken.",
  inputSchema: syncInput.shape, annotations: { idempotentHint: true },
 }, input => invoke("/api/review/sync", input, 20000));

}
