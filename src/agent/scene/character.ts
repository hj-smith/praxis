import { Agent } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { APP_IDENTITY, type PiEngine } from "../models.ts";
import type { LanguageContext, SceneBeat, SceneCastMember, SceneLine, SceneSpec } from "../../core/contracts/language.ts";
import { sceneLineText } from "../../core/native-messages.ts";

export interface CharacterInput {
	language: LanguageContext;
	spec: SceneSpec;
	character: SceneCastMember;
	beat: SceneBeat;
	nextBeat?: SceneBeat;
	lines: readonly SceneLine[];
	/** A new character starts their beat; this call must not judge the previous beat. */
	opening: boolean;
}

export interface CharacterReply {
	text: string;
	beatStatus: "hold" | "advance";
	modelFallback?: string;
}

export type CharacterCall = (input: CharacterInput) => Promise<CharacterReply>;

const replySchema = Type.Object({
	text: Type.String({ minLength: 1 }),
	beatStatus: Type.Union([Type.Literal("hold"), Type.Literal("advance")]),
});

export function characterSystemPrompt(input: CharacterInput): string {
	const targetName = new Intl.DisplayNames(["en"], { type: "language" }).of(input.language.target);
	return [
		`You are ${input.character.name}, a character in a real situation. Persona: ${input.character.persona}`,
		`Speak only ${input.language.target} (${targetName}). Respond with one or two short sentences, ` +
			"matching the level the learner has actually demonstrated in the visible dialogue.",
		"Stay in character. Do not teach grammar, explicitly correct language, grade, or switch to the learner's native language.",
		"If the learner has not accomplished the current demand, or you cannot understand them, repair naturally: " +
			"ask again, rephrase more simply, or say you did not catch it. Set beatStatus to hold. " +
			"If they accomplished the real task intelligibly, even imperfectly, set beatStatus to advance.",
		"The transcript may contain speech-recognition errors. Acoustic observations are uncalibrated hints, never grades.",
		"For an opening call, speak the new beat's opening question and set beatStatus to hold. " +
			"For a response that advances to another beat driven by you, end with a natural question for that next beat. " +
			"If another character drives the next beat, acknowledge this demand without speaking for that character.",
		"If there is no next beat and the demand is met, close the exchange naturally; do not invent another demand.",
		'Output exactly one JSON object: {"text":"your line","beatStatus":"hold"|"advance"}. No markdown or commentary.',
	].join("\n\n");
}

/** A fresh Agent and one model operation per character, using the injected cheap-slot engine. */
export async function runSceneCharacter(engine: PiEngine, input: CharacterInput): Promise<CharacterReply> {
	const agent = new Agent({
		identity: APP_IDENTITY,
		initialState: {
			systemPrompt: characterSystemPrompt(input), model: engine.model, thinkingLevel: engine.level,
			tools: [], messages: [],
		},
		streamFn: engine.streamFn,
		finishTurn: () => ({ action: "end" }),
	});
	await agent.prompt({
		role: "user", timestamp: Date.now(),
		content: [
			`Scene setting: ${input.spec.setting}\nLearner role: ${input.spec.learnerRole}`,
			`Current beat: ${JSON.stringify(input.beat)}`,
			...(input.nextBeat === undefined ? [] : [`Next beat: ${JSON.stringify(input.nextBeat)}`]),
			`Visible dialogue:\n${input.lines.map(sceneLineText).join("\n")}`,
			input.opening ? "OPENING: start your beat now. Do not assess the preceding learner line."
				: "REPLY: respond to the last learner line and decide whether the current demand has been met.",
		].join("\n\n"),
	});
	const message = agent.state.messages.findLast((m) => m.role === "assistant")!;
	if (message.role !== "assistant") throw new Error("Character returned no assistant reply");
	if (message.stopReason === "error" || message.stopReason === "aborted") {
		throw new Error(message.errorMessage || "Character generation failed");
	}
	const text = message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
	const reply: unknown = JSON.parse(text);
	if (!Value.Check(replySchema, reply)) throw new Error("Character returned invalid scene JSON");
	const modelFallback = (message as { modelFallback?: string }).modelFallback;
	return modelFallback ? { ...reply, modelFallback } : reply;
}
