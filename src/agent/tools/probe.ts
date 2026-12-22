import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";
import {
	buildProbeHandoffSteer,
	normalizeLessonPacing,
	PROBE_DONE_ACK_TEXT,
	probeDoneInputSchema,
	type LessonPacing,
	type SteerMessage,
} from "../../core/contracts.ts";
import { hasUnresolvedQuestion, hasProbeDone, type LhMessage } from "../../core/native-messages.ts";
import type { ChatStore } from "../../core/ports.ts";

/** Hard probe question caps per pacing tier (KST top-down pruning + budget). */
export const PROBE_BUDGET_LIMITS: Readonly<Record<LessonPacing, number>> = {
	fast: 2,
	standard: 4,
	deep: 6,
};

export function probeBudgetLimit(pacing?: LessonPacing): number {
	return PROBE_BUDGET_LIMITS[normalizeLessonPacing(pacing)];
}

/** Count completed (non-error) probe questions in the current session transcript. */
export function countUsedProbes(messages: readonly LhMessage[]): number {
	const answered = new Set<string>();
	for (const message of messages) {
		if (
			message.role === "toolResult"
			&& !message.isError
			&& (message.toolName === "probe" || message.toolName === "explain")
		) {
			answered.add(message.toolCallId);
		}
	}
	return answered.size;
}

export function formatProbeBudgetNotice(used: number, max: number): string {
	const clampedUsed = Math.max(0, used);
	if (clampedUsed >= max) {
		return `[Probe budget: ${clampedUsed}/${max}] Probe budget reached — on your next turn you MUST call probe_done and must NOT pose another probe question.`;
	}
	const remaining = max - clampedUsed;
	return `[Probe budget: ${clampedUsed}/${max}] (${remaining} probe${remaining === 1 ? "" : "s"} remaining before mandatory probe_done).`;
}

/** Wrap a prober quizzing tool (`probe` / `explain`) with hard budget accounting:
 *  - Every successful pose annotates `[Probe budget: used/max]` and warns when
 *    the next turn must call `probe_done`.
 *  - Once `used >= max`, further probe poses are refused (isError: true) so the
 *    turn does not terminate and the prober immediately calls `probe_done`. */
export function wrapProbeToolWithBudget<T extends AgentTool<any>>(
	tool: T,
	ctx: Pick<ProbeDoneContext, "chatId" | "chatStore">,
	pacingOverride?: LessonPacing,
): T {
	return {
		...tool,
		execute: async (toolCallId, input, signal, onUpdate) => {
			const record = ctx.chatStore.getChat(ctx.chatId);
			const max = probeBudgetLimit(pacingOverride ?? record?.settings?.pacing);
			const used = record ? countUsedProbes(record.messages) : 0;
			if (used >= max) {
				return {
					content: [
						{
							type: "text" as const,
							text: `${formatProbeBudgetNotice(used, max)} Call probe_done now with your current assessment.`,
						},
					],
					isError: true,
					details: { ok: false, budgetExceeded: true, used, max },
				};
			}
			const result = await tool.execute(toolCallId, input, signal, onUpdate);
			if (result.isError) return result;
			const notice = formatProbeBudgetNotice(used + 1, max);
			const first = result.content[0];
			const content = first?.type === "text"
				? [{ ...first, text: `${first.text}\n${notice}` }, ...result.content.slice(1)]
				: [...result.content, { type: "text" as const, text: notice }];
			return { ...result, content };
		},
	};
}

/** What the probe_done tool closes over. */
export interface ProbeDoneContext {
	chatId: string;
	/** The storage port (open-question + already-concluded checks). */
	chatStore: ChatStore;
	/** Queue the handoff steer (the wake pipeline — src/server/jobs.ts).
	 *  Injected so this module never imports the server seam. */
	deliver: (steer: SteerMessage) => void;
}

/** Does the transcript already carry a concluded probe (any state)?
 *  Wave B: the native scan (any probe_done tool call, any state) — same
 *  semantics the UIMessage part scan had. */
function probeConcluded(messages: readonly LhMessage[]): boolean {
	return hasProbeDone(messages);
}

/**
 * probe_done — the probe→planning seam (docs/archive/probe-teach-split.md §2).
 *
 * SERVER-SIDE. The prober concludes the probe by authoring the learner
 * assessment (the tool INPUT — it streams to the learner live and is
 * durable in the transcript as the tool part itself). Three outcomes:
 *
 *   ok:false + error — a question is still open ("resolve it first"), or
 *     the probe is already concluded. The refusal returns to the prober as
 *     a tool result; it fixes course and retries (the return-to-agent
 *     doctrine, same as nodeId validation).
 *   ok:true — the assessment is recorded, and the HANDOFF is queued: a
 *     steer through the wake pipeline that fires the teacher's first turn
 *     (plan authoring) the moment the prober's turn ends. Auto-wake is the
 *     user-decided trigger — the learner experiences assessment → plan as
 *     one continuous flow. CONTEXT-SLIM (owner, context diet 2026-10-09):
 *     the call's arguments already carry the assessment (durable, streamed
 *     live), so the agent sees the fixed PROBE_DONE_ACK_TEXT — never an
 *     echo. details = {ok:true} only.
 *
 * The first concluded probe_done (non-failed call plus matching successful
 * result) is also the construction seam: from that result on, every request
 * builds the TEACHER agent. Bare calls and refused results keep probing.
 */
export function probeDoneTool(ctx: ProbeDoneContext): Record<string, AgentTool<any>> {
	return {
		probe_done: {
			name: "probe_done",
			label: "probe_done",
			description:
				"Conclude the probing phase and hand off to the teaching phase. Call this ONCE, when the learner's " +
				"goal is clear and the evidence about their understanding is sufficient to choose a starting point and " +
				"plan a path. A topic request alone isn't that evidence. The input IS the learner assessment: for the " +
				"strands the lesson depends on, report what the learner can reason from, how they connect the ideas, " +
				"where their reasoning ran out, and what still needs checking. Report bounds supported by the evidence; " +
				"don't force a miss once the learner has demonstrated what the lesson needs. The assessment streams to the learner live and " +
				"becomes the handoff artifact the teacher plans from. Refused while a question is still open, and after " +
				"the probe is already concluded. After it succeeds, say your closing sentence and end your turn.",
			// The core-owned schema (contracts/probe.ts) — the SAME schema the UI
			// parse seam (tool-parts.ts) runs, so boundary-valid ⇔ consumer-parseable.
			parameters: probeDoneInputSchema,
			execute: serverExecute("probe_done", probeDoneInputSchema, async (input) => {
				const record = ctx.chatStore.getChat(ctx.chatId);
				if (!record) return { ok: false, error: `Chat not found: ${ctx.chatId}` };

				if (hasUnresolvedQuestion(record.messages)) {
					return {
						ok: false,
						error:
							"A question is still open — resolve it (or let him answer) before concluding the probe. " +
							"probe_done only fires with no question outstanding.",
					};
				}
				if (probeConcluded(record.messages)) {
					return { ok: false, error: "The probe is already concluded — probe_done fires exactly once." };
				}
				ctx.deliver(buildProbeHandoffSteer(ctx.chatId));
				// Context diet (owner, 2026-10-09): the assessment lives ONCE — as
				// this call's arguments. content is the fixed ack (the agent never
				// sees an echo); details = {ok:true} for the record/UI — the
				// probe-done card reads the call's input, which it always preferred.
				return {
					text: PROBE_DONE_ACK_TEXT,
					details: { ok: true },
				};
			}),
		},
	};
}
