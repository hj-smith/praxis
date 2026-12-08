/**
 * Teacher/prober tool for incrementally maintaining the L1 structured lesson memory board
 * (misconception ledger, tutor commitments, shared analogies/anchors) without re-reading
 * the full transcript. Returns a minimal ack so tool traffic stays tiny.
 */
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";
import type { ChatStore } from "../../core/ports.ts";
import { LESSON_MEMORY_TOOL } from "../../core/contracts/lesson-memory.ts";
import { applyLessonMemoryPatch } from "../../core/lesson-memory.ts";
import { emit } from "../../core/events.ts";

export interface LessonMemoryToolContext {
	chatId: string;
	chatStore: ChatStore;
}

const misconceptionPatchSchema = Type.Object({
	id: Type.Optional(Type.String({ description: "Existing misconception id to update (e.g. m1); omit to create a new entry." })),
	nodeId: Type.Optional(Type.String({ description: "Related plan nodeId, if applicable." })),
	summary: Type.String({ minLength: 1, description: "One-line statement of the learner's misconception." }),
	learnerQuote: Type.Optional(Type.String({ description: "Verbatim words or a concrete answer from the learner, if available." })),
	appearedAt: Type.Optional(Type.String({ description: "Optional station/turn or ISO timestamp when it surfaced." })),
	status: Type.Union([Type.Literal("open"), Type.Literal("recheck"), Type.Literal("resolved")], {
		description: "open = unresolved, recheck = just corrected and needs verification later, resolved = verified independently.",
	}),
	resolutionNote: Type.Optional(Type.String({ description: "Brief note on how it was addressed or verified." })),
});

const promisePatchSchema = Type.Object({
	id: Type.Optional(Type.String({ description: "Existing promise id to update (e.g. p1); omit to add a new promise." })),
	text: Type.String({ minLength: 1, description: "What you promised to revisit or explain later." }),
	targetNodeId: Type.Optional(Type.String({ description: "Plan nodeId where you intend to fulfill it." })),
	status: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("fulfilled")])),
});

const anchorPatchSchema = Type.Object({
	id: Type.Optional(Type.String({ description: "Existing anchor id to update (e.g. a1); omit to add a new anchor." })),
	label: Type.String({ minLength: 1, description: "Short name of the shared analogy, symbol, or framing." }),
	detail: Type.String({ minLength: 1, description: "One-sentence definition so future turns keep the exact same framing." }),
	nodeId: Type.Optional(Type.String({ description: "Related plan nodeId, if applicable." })),
});

export const lessonMemoryInputSchema = Type.Object({
	misconceptions: Type.Optional(Type.Array(misconceptionPatchSchema)),
	openPromises: Type.Optional(Type.Array(promisePatchSchema)),
	sharedAnchors: Type.Optional(Type.Array(anchorPatchSchema)),
});

export function createLessonMemoryTool(ctx: LessonMemoryToolContext): AgentTool<typeof lessonMemoryInputSchema> {
	return {
		name: LESSON_MEMORY_TOOL,
		label: LESSON_MEMORY_TOOL,
		description:
			"Incrementally update this lesson's structured L1 memory board (misconception ledger, tutor promises for later stations, and shared analogies/anchors). " +
			"Call ONLY when a learner misconception surfaces or changes status (open → recheck → resolved), when you make or fulfill a promise to revisit a topic later, " +
			"or when a key analogy/convention clicks. Omit unchanged fields; never call when nothing changed.",
		parameters: lessonMemoryInputSchema,
		execute: serverExecute(LESSON_MEMORY_TOOL, lessonMemoryInputSchema, async (input) => {
			if (!ctx.chatStore.updateMemory) {
			return { ok: false, error: "This chat store cannot save lesson memory." };
			}
			const updated = ctx.chatStore.updateMemory(ctx.chatId, (current) => applyLessonMemoryPatch(current, input));
			if (!updated) {
				return { ok: false, error: `Chat not found: ${ctx.chatId}` };
			}
			emit("record-changed", { chatId: ctx.chatId });
			return {
				text: JSON.stringify({
					ok: true,
					misconceptions: updated.misconceptions.length,
					openPromises: updated.openPromises.filter((p) => p.status === "open").length,
					sharedAnchors: updated.sharedAnchors.length,
				}),
				details: { ok: true },
			};
		}),
	};
}
