import React, { act } from "react";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { PromptEditor, type PromptEditSubmitResult } from "../components/prompt-editor.tsx";
import { SessionModel } from "../components/session-core.ts";
import { findEditablePrompt } from "../src/core/prompt-edit.ts";
import type { LhMessage } from "../src/core/native-messages.ts";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	React, window: dom.window, document: dom.document, Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
	Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true,
});

const sampleMessages: LhMessage[] = [
	{ id: "u1", role: "user", content: "Original text", timestamp: 1 } as LhMessage,
	{ id: "a1", role: "assistant", content: [{ type: "text", text: "Reply" }], stopReason: "stop", timestamp: 2, provider: "openrouter", model: "test" } as LhMessage,
];

test("PromptEditor allows unchanged attachment-preserving resubmission, disables blank text, and keeps editor open on 409 conflict", async () => {
	const target = findEditablePrompt(sampleMessages, "u1")!;
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	let cancelled = 0;
	let nextResult: PromptEditSubmitResult = { ok: false, status: 409, error: "Session changed concurrently" };
	const submitted: string[] = [];

	try {
		await act(async () => root.render(
			<PromptEditor
				target={target}
				onCancel={() => { cancelled++; }}
				onSubmit={async (_id, text) => {
					submitted.push(text);
					return nextResult;
				}}
			/>,
		));

		assert.ok(host.querySelector('[data-testid="prompt-editor-truncate-notice"]'));
		const textarea = host.querySelector<HTMLTextAreaElement>('[data-testid="prompt-editor-textarea"]')!;
		const save = host.querySelector<HTMLButtonElement>('[data-testid="prompt-editor-save"]')!;
	assert.equal(save.disabled, false, "unchanged text can be resubmitted");

		// Trigger React's controlled textarea onChange directly in linkedom
		const reactPropsKey = Object.keys(textarea).find((k) => k.startsWith("__reactProps$"))!;
		const setVal = (val: string) => {
			textarea.value = val;
			const props = (textarea as unknown as Record<string, { onChange?: (e: { target: HTMLTextAreaElement }) => void }>)[reactPropsKey]!;
			props.onChange?.({ target: textarea });
		};

		await act(async () => { setVal("   "); });
		assert.equal(save.disabled, true, "disabled when blank");

		await act(async () => { setVal("Updated text"); });
		assert.equal(save.disabled, false, "enabled when edited");

		// 409 conflict keeps editor open and shows error
		await act(async () => { save.click(); });
		assert.deepEqual(submitted, ["Updated text"]);
		assert.equal(cancelled, 0);
		assert.equal(host.querySelector('[data-testid="prompt-editor-error"]')?.textContent, "Session changed concurrently");

		// Succeeding save closes editor
		nextResult = { ok: true };
		await act(async () => { save.click(); });
		assert.equal(cancelled, 1);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

test("SessionModel.editPrompt returns 409 without retrying or truncating, and truncates + streams on 200", async () => {
	const target = findEditablePrompt(sampleMessages, "u1")!;
	let posts = 0;
	let responseStatus = 409;
	const model = new SessionModel({
		chatId: "chat_1",
		initialMessages: sampleMessages,
		fetch: async (url) => {
			if (String(url) === "/api/chat") {
				posts++;
				if (responseStatus === 409) {
					return new Response(JSON.stringify({ error: "Stale session" }), { status: 409 });
				}
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			// Stream/record calls after acceptance
			if (String(url).includes("/stream")) {
				return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
			}
			return new Response(JSON.stringify({ messages: [{ ...sampleMessages[0], content: "Edited" }], turnInFlight: false }), { status: 200 });
		},
	});

	const conflict = await model.editPrompt("u1", "Edited", target.fingerprint);
	assert.equal(conflict.ok, false);
	if (!conflict.ok) {
		assert.equal(conflict.status, 409);
		assert.equal(conflict.error, "Stale session");
	}
	assert.equal(posts, 1, "must NOT auto-retry 409 for edit-prompt");
	assert.equal(model.getState().canonicalMessages.length, 2, "must not truncate on conflict");

	responseStatus = 200;
	const ok = await model.editPrompt("u1", "Edited", target.fingerprint);
	assert.equal(ok.ok, true);
	assert.equal(model.getState().canonicalMessages.length, 1);
	assert.equal(model.getState().canonicalMessages[0]?.content, "Edited");
	model.stop();
});
