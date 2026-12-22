import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	computePromptEditFingerprint,
	findEditablePrompt,
	fnv1aHex,
	PromptEditConflictError,
	pruneOrphanedSideThreads,
	verifyAndPlanPromptEdit,
} from "../src/core/prompt-edit.ts";
import { ChatInputError, parseChatInput } from "../src/core/input-events.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { SideChatThread } from "../src/core/contracts.ts";

const user = (id: string, content: LhMessage["content"]): LhMessage => ({
	id,
	role: "user",
	content,
	timestamp: 100,
} as LhMessage);

const assistant = (id: string, text: string): LhMessage => ({
	id,
	role: "assistant",
	content: [{ type: "text", text }],
	stopReason: "stop",
	timestamp: 200,
	provider: "openrouter",
	model: "test",
} as LhMessage);

describe("prompt-edit pure core", () => {
	it("computes deterministic CAS fingerprints and plans truncation while preserving non-text attachments", () => {
		const image = { type: "image" as const, mimeType: "image/png", data: "AAAA" };
		const messages: LhMessage[] = [
			user("u1", [{ type: "text", text: "Original question" }, image]),
			assistant("a1", "First reply"),
			user("u2", "Follow up"),
			assistant("a2", "Second reply"),
		];
		const target = findEditablePrompt(messages, "u1");
		assert.ok(target);
		assert.equal(target.text, "Original question");
		assert.equal(target.tailCount, 3);
		assert.equal(target.hasAttachments, true);
		assert.equal(target.fingerprint.lastMessageId, "a2");
		assert.equal(target.fingerprint.tailHash.length, 8);
		assert.equal(target.fingerprint.tailHash, fnv1aHex(JSON.stringify(messages.slice(1))));

		const plan = verifyAndPlanPromptEdit(messages, {
			messageId: "u1",
			text: "  Revised question  ",
			fingerprint: target.fingerprint,
		});
		assert.equal(plan.messages.length, 1);
		assert.deepEqual(plan.messages[0]?.content, [{ type: "text", text: "Revised question" }, image]);
		assert.deepEqual([...plan.removedMessageIds], ["a1", "u2", "a2"]);
	});

	it("rejects stale fingerprints, missing targets, local optimistic IDs, and blank text", () => {
		const messages: LhMessage[] = [user("u1", "Hello"), assistant("a1", "Hi")];
		assert.equal(findEditablePrompt(messages, "local_1"), null);
		assert.equal(findEditablePrompt(messages, "a1"), null);

		const fp = computePromptEditFingerprint(messages, 0);
		assert.throws(
			() => verifyAndPlanPromptEdit(messages, { messageId: "u1", text: "   ", fingerprint: fp }),
			ChatInputError,
		);
		assert.throws(
			() => verifyAndPlanPromptEdit(messages, {
				messageId: "u1",
				text: "Updated",
				fingerprint: { ...fp, tailCount: 99 },
			}),
			PromptEditConflictError,
		);
		assert.throws(
			() => verifyAndPlanPromptEdit([...messages, user("u2", "Concurrent")], {
				messageId: "u1",
				text: "Updated",
				fingerprint: fp,
			}),
			PromptEditConflictError,
		);
	});

	it("allows an empty replacement when the original user message retains a non-text attachment", () => {
		const image = { type: "image" as const, mimeType: "image/png", data: "AAAA" };
		const messages: LhMessage[] = [user("u1", [{ type: "text", text: "Caption" }, image]), assistant("a1", "Reply")];
		const target = findEditablePrompt(messages, "u1")!;
		const plan = verifyAndPlanPromptEdit(messages, { messageId: "u1", text: "   ", fingerprint: target.fingerprint });
		assert.deepEqual(plan.messages[0]?.content, [image]);
	});

	it("prunes only orphaned side threads whose anchor message was removed", () => {
		const kept: LhMessage[] = [user("u1", "Topic"), assistant("a1", "Early explanation"), user("u2", "Edited")];
		const thread = (id: string, anchorMessageId: string): SideChatThread => ({
			id,
			anchor: { messageId: anchorMessageId, partId: `${anchorMessageId}-t0`, blockIndex: 0, blockText: "x" },
			open: false,
			messages: [],
			createdAt: "2026-01-01T00:00:00Z",
		});
		const pruned = pruneOrphanedSideThreads([thread("t1", "a1"), thread("t2", "a2")], kept);
		assert.deepEqual(pruned.map((item) => item.id), ["t1"]);
	});

	it("validates edit-prompt input events strictly", () => {
		const parsed = parseChatInput({
			type: "edit-prompt",
			messageId: "u1",
			text: "Better prompt",
			fingerprint: { expectedText: "Old", tailCount: 1, lastMessageId: "a1", tailHash: "deadbeef" },
		});
		assert.equal(parsed.type, "edit-prompt");
		assert.throws(() => parseChatInput({ type: "edit-prompt", messageId: "u1", text: "   ", fingerprint: { expectedText: "Old", tailCount: 0, lastMessageId: "u1", tailHash: "00000000" } }), ChatInputError);
		assert.throws(() => parseChatInput({ type: "edit-prompt", messageId: "u1", text: "Ok", fingerprint: null }), ChatInputError);
	});
});
