import type { SceneLine, SceneSpec, SceneState } from "./contracts/language.ts";
import { cleanToolCallIds, type LhMessage } from "./native-messages.ts";
import { Type } from "typebox";
import { resolveTargetId } from "./chains.ts";

export const sceneSpecSchema = Type.Object({
	setting: Type.String({ description: "Where and what is happening, in the learner's native language." }),
	learnerRole: Type.String({ description: "The learner's role, in the native language." }),
	goals: Type.Array(Type.String(), {
		minItems: 1, maxItems: 4,
		description: "Visible situational goals in the native language, never naming patterns. " +
			"Give each goal a completing beat with its zero-based goal index, so progress can be shown.",
	}),
	cast: Type.Array(Type.Object({
		id: Type.String({ description: "Stable unique character id." }),
		name: Type.String({ description: "Display name in the target language's world, e.g. Marta." }),
		persona: Type.String({ description: "Hidden: who this person is, how they talk, and what they want." }),
		gender: Type.Optional(Type.Union([Type.Literal("f"), Type.Literal("m")])),
		voice: Type.Optional(Type.String({ description: "An explicit local speech voice ID, only if known. Normally OMIT; never a voice description." })),
	}), { minItems: 1, maxItems: 3 }),
	beats: Type.Array(Type.Object({
		id: Type.String(), speaker: Type.String({ description: "The cast id driving this beat." }),
		intent: Type.String({ description: "Hidden: what the character is trying to get done." }),
		demand: Type.String({ description: "Hidden: what the learner needs to say or understand in this situation." }),
		expected: Type.Optional(Type.String({ description: "Hidden: one acceptable target-language utterance." })),
		target: Type.Optional(Type.Array(Type.String({ description: "Proposition ID exercised by this beat." }))),
		goal: Type.Optional(Type.Integer({
			minimum: 0,
			description: "Zero-based index of the visible goal this beat completes. Fill for every goal-completing beat; " +
				"omit only for intermediate beats. Every visible goal needs a completing beat.",
		})),
	}), { minItems: 2, maxItems: 8 }),
	opening: Type.Object({
		speaker: Type.String({ description: "Cast id speaking the first line." }),
		text: Type.String({ description: "The opening line in the target language, said to the learner." }),
	}),
});

export function sceneSpecProblems(spec: SceneSpec, nodes: ReadonlyArray<{ id: string; name: string }>): string[] {
	const problems: string[] = [];
	const cast = new Set(spec.cast.map((member) => member.id));
	if (cast.size !== spec.cast.length) problems.push("scene.cast ids must be unique");
	if (new Set(spec.beats.map((beat) => beat.id)).size !== spec.beats.length) problems.push("scene.beats ids must be unique");
	if (!cast.has(spec.opening.speaker)) problems.push("scene.opening.speaker must be a cast id");
	for (const beat of spec.beats) {
		if (!cast.has(beat.speaker)) problems.push(`scene beat ${beat.id}: speaker must be a cast id`);
		if (beat.goal !== undefined && (!Number.isInteger(beat.goal) || beat.goal < 0 || beat.goal >= spec.goals.length)) {
			problems.push(`scene beat ${beat.id}: goal must be a valid zero-based goals index`);
		}
		for (const target of beat.target ?? []) {
			if (resolveTargetId(target, nodes) === null) problems.push(`scene beat ${beat.id}: unknown proposition target ${target}`);
		}
	}
	return problems;
}

/** Fold a cleanly posed scene, including its opening and its eventual conclude. */
export function sceneStateOf(messages: readonly LhMessage[], problemCallId: string): SceneState | null {
	const clean = cleanToolCallIds(messages);
	let state: SceneState | null = null;
	for (const message of messages) {
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type !== "toolCall" || !clean.has(block.id)) continue;
				if (block.name === "problem") {
					if (block.id !== problemCallId) continue;
					const input = block.arguments as unknown as { mode: string; scene?: SceneSpec };
					if (input.mode !== "scene") return null;
					const spec = input.scene!;
					state = {
						problemCallId, spec,
						lines: [{ problemCallId, role: "character", ...spec.opening, beat: spec.beats[0]!.id }],
						activeBeat: spec.beats[0]!.id,
						goalsDone: spec.goals.map(() => false), finished: false, concluded: false,
					};
				}
				if (block.name === "conclude" && state !== null) state.concluded = true;
			}
		}
		if (message.role !== "custom" || message.customType !== "scene-line" || state === null) continue;
		const line = message.details as SceneLine;
		if (line.problemCallId !== problemCallId) continue;
		state.lines.push(line);
		if (line.role !== "character" || (line.beatStatus !== "advance" && line.beatStatus !== "done")) continue;
		const index = state.spec.beats.findIndex((beat) => beat.id === line.beat);
		const beat = state.spec.beats[index]!;
		if (beat.goal !== undefined) state.goalsDone[beat.goal] = true;
		state.activeBeat = state.spec.beats[index + 1]?.id ?? null;
		state.finished = state.activeBeat === null;
	}
	return state;
}

export function sceneForConclude(messages: readonly LhMessage[], concludeCallId: string): SceneState | null {
	const clean = cleanToolCallIds(messages);
	let problemCallId: string | null = null;
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			if (block.id === concludeCallId) return problemCallId === null ? null : sceneStateOf(messages, problemCallId);
			if (block.name === "problem" && clean.has(block.id)) problemCallId = block.id;
		}
	}
	return null;
}
