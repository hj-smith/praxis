import type { Message } from "@earendil-works/pi-ai";
import { toClaudeInput } from "../claude-code/transcript.ts";

export const ANTIGRAVITY_INPUT_BUDGET = 175_000;
export const ANTIGRAVITY_COMPACT_THRESHOLD = 140_000;
export const ANTIGRAVITY_REBUILD_TARGET = 120_000;
export const ANTIGRAVITY_INPUT_TOO_LONG = "Antigravity input exceeds 175000 UTF-8 bytes";

export function antigravityPrompt(systemPrompt: string, conversation: string): string {
	return [
		"You are running a Praxis learning session. Use the Praxis instructions and conversation below.",
		"Do not read global collaboration manuals, workspace instructions, or other local files. Use the learnharness MCP tools for Praxis actions, attachments and learner questions.",
		"[Praxis instructions]", systemPrompt,
		"[Praxis conversation]", conversation,
	].join("\n\n");
}

/** Incremental turn payload for an already-initialized Antigravity CLI session. */
export function antigravityDeltaPrompt(conversation: string): string {
	return [
		"[Praxis conversation update]",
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
	return /conversation\s+["']?[^"'\s]+["']?\s+not found|session\s+.*not found|invalid\s+conversation|cannot\s+resume|unable\s+to\s+resume/i.test(detail);
}

function truncateUtf8(text: string, maxBytes: number, suffix: string): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	const suffixBytes = Buffer.byteLength(suffix, "utf8");
	const limit = Math.max(0, maxBytes - suffixBytes);
	let lo = 0;
	let hi = text.length;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (Buffer.byteLength(text.slice(0, mid), "utf8") <= limit) lo = mid;
		else hi = mid - 1;
	}
	return text.slice(0, lo).trimEnd() + suffix;
}

const IMAGE_PLACEHOLDER = "[Image available only through compatible Praxis attachment tools.]";
const COMPACT_IMAGE_PLACEHOLDER = "[Image omitted]";

function shrinkGraphContextMessages(messages: Message[], maxBytes: number): Message[] {
	return messages.map((message) => {
		if (message.role !== "user") return message;
		const text = typeof message.content === "string"
			? message.content
			: message.content.map((part) => part.type === "text" ? part.text : "").join("\n");
		const looksLikeGraphContext = text.includes("Selected knowledge points") || text.includes("Knowledge graph") || text.includes("图谱") || text.includes("相关知识点");
		if (!looksLikeGraphContext || Buffer.byteLength(text, "utf8") <= maxBytes) return message;
		return {
			...message,
			content: truncateUtf8(text, maxBytes, "\n[Older graph context shortened to fit session limit.]"),
		};
	});
}

function shrinkOldToolResults(messages: Message[], keepRecent: number, maxResultBytes: number): Message[] {
	const toolResultIndices: number[] = [];
	for (let i = 0; i < messages.length; i++) {
		if (messages[i]!.role === "toolResult") toolResultIndices.push(i);
	}
	const protectedSet = new Set(toolResultIndices.slice(-keepRecent));
	return messages.map((message, index) => {
		if (message.role !== "toolResult" || protectedSet.has(index)) return message;
		const text = message.content.map((part) => part.type === "text" ? part.text : COMPACT_IMAGE_PLACEHOLDER).join("\n");
		if (Buffer.byteLength(text, "utf8") <= maxResultBytes) return message;
		return {
			...message,
			content: [{ type: "text", text: truncateUtf8(text, maxResultBytes, "\n[Earlier tool output shortened.]") }],
		};
	});
}

function shrinkOldImageDescriptions(messages: Message[], keepRecent: number): Message[] {
	const cutoff = Math.max(0, messages.length - keepRecent);
	return messages.map((message, index) => {
		if (index >= cutoff) return message;
		if (message.role === "user" && Array.isArray(message.content)) {
			return {
				...message,
				content: message.content.map((part) => part.type === "image"
					? { type: "text" as const, text: COMPACT_IMAGE_PLACEHOLDER }
					: part),
			};
		}
		if (message.role === "toolResult") {
			return {
				...message,
				content: message.content.map((part) => part.type === "image"
					? { type: "text" as const, text: COMPACT_IMAGE_PLACEHOLDER }
					: part),
			};
		}
		return message;
	});
}

/** Progressively tighten older context (graph context → old tool results →
 *  old image descriptions → oldest history messages) so a fresh/rebuilt
 *  Antigravity CLI session fits within `budget` without ever switching models.
 *  Never alters a single-message prompt whose own text exceeds the budget. */
export function fitAntigravityPrompt(
	systemPrompt: string,
	messages: readonly Message[],
	budget = ANTIGRAVITY_INPUT_BUDGET,
): { prompt: string; bytes: number; trimmed: boolean } {
	const build = (list: readonly Message[]) => {
		const conversation = formatAntigravityConversation(list).replaceAll(IMAGE_PLACEHOLDER, IMAGE_PLACEHOLDER);
		const prompt = antigravityPrompt(systemPrompt, conversation);
		return { prompt, bytes: Buffer.byteLength(prompt, "utf8") };
	};

	const nonSystem = messages.filter((message) => message.role !== "system");
	const initial = build(nonSystem);
	if (initial.bytes <= budget || nonSystem.length <= 1) {
		return { ...initial, trimmed: false };
	}

	// Step 1: tighten graph-context summaries
	let working = shrinkGraphContextMessages([...nonSystem], 8_000);
	let current = build(working);
	if (current.bytes <= budget) return { ...current, trimmed: true };

	// Step 2: fold older tool results while preserving the most recent 4
	working = shrinkOldToolResults(working, 4, 1_200);
	current = build(working);
	if (current.bytes <= budget) return { ...current, trimmed: true };

	// Step 3: tighten older image placeholders and aggressively fold older tool results
	working = shrinkOldImageDescriptions(working, 4);
	working = shrinkOldToolResults(working, 2, 400);
	working = shrinkGraphContextMessages(working, 2_000);
	current = build(working);
	if (current.bytes <= budget) return { ...current, trimmed: true };

	// Step 4: drop oldest non-summary history turns while keeping any leading
	// compaction summary / L1+L2 lesson memory handoff and the latest user/tool tail intact.
	const isProtectedHead = (msg: Message | undefined): boolean => {
		if (!msg || msg.role !== "user") return false;
		const text = typeof msg.content === "string"
			? msg.content
			: msg.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
		return text.includes("[SESSION HISTORY COMPACTED]") || text.includes("[LESSON MEMORY");
	};
	const head: Message[] = [];
	let tailStart = 0;
	while (tailStart < working.length - 1 && isProtectedHead(working[tailStart])) {
		head.push(working[tailStart]!);
		tailStart++;
	}
	let tail = working.slice(tailStart);
	while (tail.length > 1) {
		// Drop from the front of tail; keep assistant+toolResult pairs clean by
		// advancing until the next user/assistant boundary.
		let drop = 1;
		while (drop < tail.length - 1 && tail[drop]?.role === "toolResult") drop++;
		tail = tail.slice(drop);
		const candidate = [
			...head,
			{ role: "user" as const, content: "[Earlier turns omitted to fit the session input limit; continue seamlessly from the summary and recent turns below.]", timestamp: 0 },
			...tail,
		];
		current = build(candidate);
		if (current.bytes <= budget) return { ...current, trimmed: true };
	}

	// Final fallback: head + last message only
	const minimal = [...head, ...tail];
	current = build(minimal);
	return { ...current, trimmed: true };
}

export function logAntigravityInput(purpose: string, model: string, prompt: string): number {
	const bytes = Buffer.byteLength(prompt, "utf8");
	const line = `[antigravity] input purpose=${purpose} model=${model} bytes=${bytes}`;
	if (bytes > ANTIGRAVITY_INPUT_BUDGET) console.warn(`${line} exceeds ${ANTIGRAVITY_INPUT_BUDGET} bytes`);
	else console.info(line);
	return bytes;
}
