import type { Message } from "@earendil-works/pi-ai";
import { toClaudeInput } from "../claude-code/transcript.ts";

export const ANTIGRAVITY_INPUT_BUDGET = 175_000;
export const ANTIGRAVITY_COMPACT_THRESHOLD = 140_000;
export const ANTIGRAVITY_REBUILD_TARGET = 120_000;
const QUESTION_HANDOFF = "When you introduce a learner question in a teaching response, call the corresponding quiz, probe, ask_user_question, or problem tool in that same response. Pose the question before ending the step.";

export function antigravityInputFrames(prompt: string): string[] {
	if (Buffer.byteLength(prompt, "utf8") <= ANTIGRAVITY_REBUILD_TARGET) return [prompt];
	const parts: string[] = [];
	let start = 0;
	let end = 0;
	let bytes = 0;
	for (const character of prompt) {
		const size = Buffer.byteLength(character, "utf8");
		if (bytes + size > ANTIGRAVITY_REBUILD_TARGET) {
			parts.push(prompt.slice(start, end));
			start = end;
			bytes = 0;
		}
		end += character.length;
		bytes += size;
	}
	parts.push(prompt.slice(start));
	return parts.map((text, index) => {
		const position = `${index + 1}/${parts.length}`;
		const instruction = index === parts.length - 1
			? `Praxis input part ${position}. The learner turn is complete. Use all parts in order and answer the learner now.`
			: `Praxis input part ${position} of one learner turn. Read and retain this material. Reply only READY. Do not call tools or answer before the final part.`;
		return `${instruction}\n\n${text}`;
	});
}

export function antigravityPrompt(systemPrompt: string, conversation: string): string {
	return [
		"You are running a Praxis learning session. Use the Praxis instructions and conversation below.",
		"Do not read global collaboration manuals, workspace instructions, or other local files. Use the learnharness MCP tools for Praxis actions, attachments and learner questions.",
		QUESTION_HANDOFF,
		"[Praxis instructions]", systemPrompt,
		"[Praxis conversation]", conversation,
	].join("\n\n");
}

/** Incremental turn payload for an already-initialized Antigravity CLI session. */
export function antigravityDeltaPrompt(conversation: string): string {
	return [
		"[Praxis conversation update]",
		QUESTION_HANDOFF,
		conversation,
	].join("\n\n");
}

export function formatAntigravityConversation(messages: readonly Message[]): string {
	const input = toClaudeInput(messages as Message[]);
	return input.userContent
		.map((part) => part.type === "text" ? part.text : "[Image available only through compatible Praxis attachment tools.]")
		.join("\n");
}

export function antigravityFullPromptBytes(systemPrompt: string, messages: readonly Message[]): number {
	const conversation = formatAntigravityConversation(messages);
	return Buffer.byteLength(antigravityPrompt(systemPrompt, conversation), "utf8");
}

export function isAntigravitySessionLostError(detail: string): boolean {
	return /(?:conversation|session)(?:\s+id)?(?:\s+["'][^"']+["']|\s+[\w-]+)?\s+(?:was\s+)?(?:not found|does not exist)/i.test(detail);
}

/** Build the complete prompt without silently dropping tool outputs, images,
 *  or earlier turns; long prompts are delivered intact via antigravityInputFrames. */
export function fitAntigravityPrompt(
	systemPrompt: string,
	messages: readonly Message[],
	_budget = ANTIGRAVITY_INPUT_BUDGET,
): { prompt: string; bytes: number; trimmed: boolean } {
	const nonSystem = messages.filter((message) => message.role !== "system");
	const conversation = formatAntigravityConversation(nonSystem);
	const prompt = antigravityPrompt(systemPrompt, conversation);
	return { prompt, bytes: Buffer.byteLength(prompt, "utf8"), trimmed: false };
}
