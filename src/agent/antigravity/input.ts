import type { Message } from "@earendil-works/pi-ai";
import { toClaudeInput } from "../claude-code/transcript.ts";

export const ANTIGRAVITY_INPUT_BUDGET = 175_000;
export const ANTIGRAVITY_COMPACT_THRESHOLD = 140_000;
export const ANTIGRAVITY_REBUILD_TARGET = 120_000;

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
	return /(?:conversation|session)(?:\s+id)?(?:\s+["'][^"']+["']|\s+[\w-]+)?\s+(?:was\s+)?(?:not found|does not exist)/i.test(detail);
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

const COMPACT_IMAGE_PLACEHOLDER = "[Image omitted]";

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

function shrinkOldImageDescriptions(messages: Message[], cutoff: number): Message[] {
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

export function fitAntigravityPrompt(
	systemPrompt: string,
	messages: readonly Message[],
	budget = ANTIGRAVITY_INPUT_BUDGET,
): { prompt: string; bytes: number; trimmed: boolean } {
	const build = (list: readonly Message[]) => {
		const conversation = formatAntigravityConversation(list);
		const prompt = antigravityPrompt(systemPrompt, conversation);
		return { prompt, bytes: Buffer.byteLength(prompt, "utf8") };
	};

	const nonSystem = messages.filter((message) => message.role !== "system");
	const initial = build(nonSystem);
	if (initial.bytes <= budget || nonSystem.length <= 1) {
		return { ...initial, trimmed: false };
	}

	// Preserve the latest learner message and everything after it.
	const latestUser = nonSystem.findLastIndex((message) => {
		if (message.role !== "user") return false;
		const first = typeof message.content === "string" ? undefined : message.content[0];
		return first?.type !== "text" || !first.text.startsWith("Recorded learner–helper conversation update\nConversation: ");
	});
	const tailStartIndex = latestUser < 0 ? nonSystem.length - 1 : latestUser;
	const recent = nonSystem.slice(tailStartIndex);
	let older = shrinkOldToolResults(nonSystem.slice(0, tailStartIndex), 4, 1_200);
	let current = build([...older, ...recent]);
	if (current.bytes <= budget) return { ...current, trimmed: true };

	older = shrinkOldImageDescriptions(older, Math.min(older.length, Math.max(0, nonSystem.length - 4)));
	older = shrinkOldToolResults(older, 2, 400);
	current = build([...older, ...recent]);
	if (current.bytes <= budget) return { ...current, trimmed: true };

	// Drop oldest non-summary history turns while keeping any leading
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
	while (tailStart < older.length && isProtectedHead(older[tailStart])) {
		head.push(older[tailStart]!);
		tailStart++;
	}
	let tail = older.slice(tailStart);
	while (tail.length > 0) {
		// Drop from the front of tail; keep assistant+toolResult pairs clean by
		// advancing until the next user/assistant boundary.
		let drop = 1;
		while (drop < tail.length && tail[drop]?.role === "toolResult") drop++;
		tail = tail.slice(drop);
		const candidate = [
			...head,
			{ role: "user" as const, content: "[Earlier turns omitted to fit the session input limit; continue seamlessly from the summary and recent turns below.]", timestamp: 0 },
			...tail,
			...recent,
		];
		current = build(candidate);
		if (current.bytes <= budget) return { ...current, trimmed: true };
	}

	// Final fallback: head + latest learner turn
	const minimal = [...head, ...recent];
	current = build(minimal);
	return { ...current, trimmed: true };
}
