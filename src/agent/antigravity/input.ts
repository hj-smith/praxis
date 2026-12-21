import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { toClaudeInput } from "../claude-code/transcript.ts";

export const ANTIGRAVITY_INPUT_BUDGET = 175_000;
export const ANTIGRAVITY_COMPACT_THRESHOLD = 140_000;
export const ANTIGRAVITY_REBUILD_TARGET = 120_000;
const QUESTION_HANDOFF = "When you introduce a learner question in a teaching response, call the corresponding quiz, probe, ask_user_question, or problem tool in that same response. Pose the question before ending the step.";

const IMAGE_EXTENSIONS: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/jpg": ".jpg",
	"image/webp": ".webp",
	"image/gif": ".gif",
	"image/bmp": ".bmp",
	"image/svg+xml": ".svg",
	"image/avif": ".avif",
	"image/tiff": ".tiff",
};

export type MaterializedAntigravityImage = {
	filePath: string;
	displayPath: string;
	mimeType: string;
	data: string;
};

function imageExtensionForMime(mimeType: string): string {
	const normalized = mimeType.split(";")[0]!.trim().toLowerCase();
	if (IMAGE_EXTENSIONS[normalized]) return IMAGE_EXTENSIONS[normalized];
	const subtype = normalized.startsWith("image/") ? normalized.slice("image/".length).split("+")[0] : "";
	return subtype && /^[a-z0-9]+$/.test(subtype) ? `.${subtype}` : ".png";
}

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

export function antigravityPrompt(systemPrompt: string, conversation: string, hasImages = false): string {
	const accessRule = hasImages
		? "Do not read global collaboration manuals, workspace instructions, or unrelated local files. Call read_file only for the explicit image file paths listed in the conversation below; use the learnharness MCP tools for Praxis actions, attachments and learner questions."
		: "Do not read global collaboration manuals, workspace instructions, or other local files. Use the learnharness MCP tools for Praxis actions, attachments and learner questions.";
	return [
		"You are running a Praxis learning session. Use the Praxis instructions and conversation below.",
		accessRule,
		QUESTION_HANDOFF,
		"[Praxis instructions]", systemPrompt,
		"[Praxis conversation]", conversation,
	].join("\n\n");
}

/** Incremental turn payload for an already-initialized Antigravity CLI session. */
export function antigravityDeltaPrompt(conversation: string, hasImages = false): string {
	return [
		"[Praxis conversation update]",
		...(hasImages ? ["Call read_file only for the explicit image file paths listed below to inspect the attached images."] : []),
		QUESTION_HANDOFF,
		conversation,
	].join("\n\n");
}

export function extractAntigravityConversation(
	messages: readonly Message[],
	imagesDir?: string,
): { conversation: string; images: MaterializedAntigravityImage[] } {
	const input = toClaudeInput(messages as Message[]);
	const images: MaterializedAntigravityImage[] = [];
	const conversation = input.userContent
		.map((part) => {
			if (part.type === "text") return part.text;
			if (!imagesDir) return "[Image available only through compatible Praxis attachment tools.]";
			const index = images.length + 1;
			const ext = imageExtensionForMime(part.source.media_type);
			const filePath = join(imagesDir, `img-${index}${ext}`);
			const displayPath = filePath.replaceAll("\\", "/");
			images.push({ filePath, displayPath, mimeType: part.source.media_type, data: part.source.data });
			return `[Image ${index}: saved locally at ${JSON.stringify(displayPath)}. Call read_file with Path ${JSON.stringify(displayPath)} to inspect this image.]`;
		})
		.join("\n");
	return { conversation, images };
}

export function formatAntigravityConversation(messages: readonly Message[]): string {
	return extractAntigravityConversation(messages).conversation;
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
