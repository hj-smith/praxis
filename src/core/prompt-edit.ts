import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { SideChatThread } from "./contracts.ts";
import { ChatInputError } from "./input-events.ts";
import type { LhMessage } from "./native-messages.ts";
import { sideSegmentId } from "./side-chat.ts";

export interface PromptEditFingerprint {
	expectedText: string;
	tailCount: number;
	lastMessageId: string;
	tailHash: string;
}

export interface PromptEditTarget {
	messageId: string;
	index: number;
	text: string;
	tailCount: number;
	hasAttachments: boolean;
	fingerprint: PromptEditFingerprint;
}

export interface PromptEditPlan {
	messages: LhMessage[];
	removedMessageIds: Set<string>;
	targetIndex: number;
}

export class PromptEditConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PromptEditConflictError";
	}
}

/** Deterministic 32-bit FNV-1a hash as 8-char lowercase hex. */
export function fnv1aHex(input: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < input.length; i++) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}

export function userMessageText(message: LhMessage): string {
	if (message.role !== "user") return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter((block): block is TextContent => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

export function userMessageHasNonTextContent(message: LhMessage): boolean {
	if (message.role !== "user" || !Array.isArray(message.content)) return false;
	return message.content.some((block) => block?.type !== "text");
}

export function computePromptEditFingerprint(messages: readonly LhMessage[], index: number): PromptEditFingerprint {
	const target = messages[index];
	if (!target || target.role !== "user") {
		throw new PromptEditConflictError("Target message is not an editable user message.");
	}
	const tail = messages.slice(index + 1);
	return {
		expectedText: userMessageText(target),
		tailCount: tail.length,
		lastMessageId: messages.at(-1)?.id ?? "",
		tailHash: fnv1aHex(JSON.stringify(tail)),
	};
}

export function findEditablePrompt(messages: readonly LhMessage[], messageId: string): PromptEditTarget | null {
	if (!messageId || messageId.startsWith("local_")) return null;
	const index = messages.findIndex((message) => message.id === messageId);
	if (index < 0) return null;
	const target = messages[index]!;
	if (target.role !== "user") return null;
	const fingerprint = computePromptEditFingerprint(messages, index);
	return {
		messageId,
		index,
		text: fingerprint.expectedText,
		tailCount: fingerprint.tailCount,
		hasAttachments: userMessageHasNonTextContent(target),
		fingerprint,
	};
}

function replaceUserMessageText(message: Extract<LhMessage, { role: "user" }>, nextText: string): Extract<LhMessage, { role: "user" }> {
	if (typeof message.content === "string") {
		return { ...message, content: nextText, timestamp: Date.now() };
	}
	const nonText = Array.isArray(message.content)
		? message.content.filter((block): block is ImageContent => block?.type !== "text")
		: [];
	const content: (TextContent | ImageContent)[] = nextText.length > 0
		? [{ type: "text", text: nextText }, ...nonText]
		: nonText;
	return { ...message, content, timestamp: Date.now() };
}

export function verifyAndPlanPromptEdit(
	messages: readonly LhMessage[],
	input: { messageId: string; text: string; fingerprint: PromptEditFingerprint },
): PromptEditPlan {
	const trimmed = input.text.trim();
	const index = messages.findIndex((message) => message.id === input.messageId);
	if (index < 0) throw new PromptEditConflictError("The edited message is no longer present in this session.");
	const target = messages[index]!;
	if (target.role !== "user") throw new PromptEditConflictError("Only learner messages can be edited.");
	if (!trimmed && !userMessageHasNonTextContent(target)) throw new ChatInputError("Edited message cannot be empty.");

	const actual = computePromptEditFingerprint(messages, index);
	if (
		actual.expectedText !== input.fingerprint.expectedText
		|| actual.tailCount !== input.fingerprint.tailCount
		|| actual.lastMessageId !== input.fingerprint.lastMessageId
		|| actual.tailHash !== input.fingerprint.tailHash
	) {
		throw new PromptEditConflictError("The session changed while editing. Reload and try again.");
	}

	const updated = replaceUserMessageText(target, trimmed);
	const kept = [...messages.slice(0, index), updated];
	const removedMessageIds = new Set(messages.slice(index + 1).map((message) => message.id));
	return { messages: kept, removedMessageIds, targetIndex: index };
}

/** Drop side threads whose anchor message was truncated away by a prompt edit. */
export function pruneOrphanedSideThreads(
	threads: readonly SideChatThread[],
	keptMessages: readonly LhMessage[],
): SideChatThread[] {
	if (!threads.length) return [];
	const keptIds = new Set(keptMessages.map((message) => message.id));
	return threads.filter((thread) => {
		const anchorId = thread.anchor?.messageId;
		if (!anchorId || !keptIds.has(anchorId)) return false;
		return sideSegmentId(keptMessages, anchorId) !== undefined;
	});
}
