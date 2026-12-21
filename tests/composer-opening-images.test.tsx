import React, { act } from "react";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { Composer } from "../components/composer.tsx";
import { PluginComposer } from "../components/plugin-composer.tsx";
import { startDraftSession } from "../components/new-session.tsx";
import { readOpeningPromptEntry, clearOpeningPrompt } from "../components/opening-prompt.ts";
import type { CaptureClipboardSubmission } from "../components/plugin-submission-adapters.ts";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	React, window: dom.window, document: dom.document, Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true,
});
if (typeof URL.createObjectURL !== "function") {
	Object.assign(URL, { createObjectURL: () => "blob:test-image", revokeObjectURL: () => {} });
}

function pasteImage(target: Element, file: File) {
	const event = new dom.window.Event("paste", { bubbles: true, cancelable: true });
	Object.defineProperty(event, "clipboardData", { value: { files: [file], items: [], getData: () => "" } });
	target.dispatchEvent(event);
	return event;
}

test("Composer accepts pasted images, enables image-only sending, and passes captured files to onSend", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	let received: readonly File[] = [];
	try {
		await act(async () => root.render(
			<Composer
				busy={false}
				value=""
				onChange={() => {}}
				onSend={(capture?: CaptureClipboardSubmission) => { received = capture?.().files ?? []; }}
				onStop={() => {}}
				canSend={false}
			/>,
		));
		const input = host.querySelector("[data-file-path-input]")!;
		const button = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
		assert.equal(button.disabled, true);

		const file = new File(["img-bytes"], "graph.png", { type: "image/png" });
		await act(async () => { pasteImage(input, file); });
		assert.ok(host.querySelector('[data-testid="pending-images"]'));
		assert.equal(button.disabled, false, "pasted image enables image-only send");

		const form = host.querySelector("form")!;
		await act(async () => { form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
		assert.equal(received.length, 1);
		assert.equal(received[0]?.name, "graph.png");
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

test("PluginComposer opts out of learner image paste", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () => root.render(
			<PluginComposer value="" onChange={() => {}} onSend={() => {}} />,
		));
		const input = host.querySelector('[role="textbox"]')!;
		const file = new File(["img-bytes"], "ignored.png", { type: "image/png" });
		let event!: Event;
		await act(async () => { event = pasteImage(input, file); });
		assert.equal(host.querySelector('[data-testid="pending-images"]'), null);
		assert.equal(event.defaultPrevented, true, "PathInput still handles plain paste safely");
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

test("startDraftSession accepts image-only opening prompt and hands off the image draft", async () => {
	const store = new Map<string, string>();
	const orig = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
	Object.defineProperty(globalThis, "sessionStorage", {
		configurable: true,
		value: {
			getItem: (k: string) => store.get(k) ?? null,
			setItem: (k: string, v: string) => { store.set(k, v); },
			removeItem: (k: string) => { store.delete(k); },
		},
	});
	try {
		const file = new File(["img-bytes"], "problem.png", { type: "image/png" });
		const fetchLike = (async () => Response.json({ id: "chat_img" })) as typeof fetch;
		const target = await startDraftSession("", fetchLike, undefined, undefined, undefined, undefined, undefined, [file]);
		assert.equal(target, "/chat/chat_img");
		const entry = readOpeningPromptEntry("chat_img");
		assert.equal(entry?.text, "");
		assert.equal(entry?.imageDraft?.images.length, 1);
		clearOpeningPrompt("chat_img");
	} finally {
		if (orig) Object.defineProperty(globalThis, "sessionStorage", orig);
		else Reflect.deleteProperty(globalThis, "sessionStorage");
	}
});
