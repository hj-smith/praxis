import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { CitationCommentEditor, commentDismissalOutcome, commentKeyAction } from "../components/citation-comment-editor.tsx";

const documentFor = (node: React.ReactNode) => parseHTML(`<html><body>${renderToStaticMarkup(node)}</body></html>`).document;
const key = (over: Partial<{ key: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; isComposing: boolean }>) =>
	({ key: "a", shiftKey: false, metaKey: false, ctrlKey: false, isComposing: false, ...over });

describe("commentDismissalOutcome", () => {
	it("Escape always closes without saving", () => {
		assert.equal(commentDismissalOutcome({ reason: "escape", draft: "typed", saved: undefined }), "close");
	});
	it("commits typed text when dismissed by clicking away or leaving", () => {
		assert.equal(commentDismissalOutcome({ reason: "outside", draft: "typed", saved: undefined }), "commit");
		assert.equal(commentDismissalOutcome({ reason: "focus-out", draft: "edited", saved: "old" }), "commit");
	});
	it("closes when nothing changed", () => {
		assert.equal(commentDismissalOutcome({ reason: "outside", draft: null, saved: "old" }), "close");
		assert.equal(commentDismissalOutcome({ reason: "outside", draft: " old ", saved: "old" }), "close");
	});
	it("commits a long comment on dismissal", () => {
		assert.equal(commentDismissalOutcome({ reason: "outside", draft: "评".repeat(20_000), saved: undefined }), "commit");
	});
});

describe("commentKeyAction", () => {
	it("maps Enter, ⌘/Ctrl+Enter, Shift+Enter and Escape", () => {
		assert.equal(commentKeyAction(key({ key: "Enter" })), "save");
		assert.equal(commentKeyAction(key({ key: "Enter", metaKey: true })), "save-send");
		assert.equal(commentKeyAction(key({ key: "Enter", ctrlKey: true })), "save-send");
		assert.equal(commentKeyAction(key({ key: "Enter", shiftKey: true })), null);
		assert.equal(commentKeyAction(key({ key: "Escape" })), "cancel");
		assert.equal(commentKeyAction(key({ key: "Enter", isComposing: true })), null);
	});
});

describe("CitationCommentEditor", () => {
	it("renders the labelled textarea and both buttons", () => {
		const document = documentFor(<CitationCommentEditor initial={undefined} onDraftChange={() => {}} onSave={() => {}} onCancel={() => {}} />);
		const area = document.querySelector("textarea")!;
		assert.equal(area.getAttribute("aria-label"), "Comment on selected text");
		assert.equal(area.getAttribute("placeholder"), "Add an optional comment...");
		assert.deepEqual([...document.querySelectorAll("button")].map((b) => b.textContent), ["Cancel", "Save"]);
	});
	it("leaves Save enabled with a long comment", () => {
		const comment = "评".repeat(20_000);
		const document = documentFor(<CitationCommentEditor initial={comment} onDraftChange={() => {}} onSave={() => {}} onCancel={() => {}} />);
		const save = [...document.querySelectorAll("button")].at(-1)!;
		assert.equal(save.textContent, "Save");
		assert.equal(save.hasAttribute("disabled"), false);
		assert.equal(document.querySelector("textarea")!.value, comment);
	});
	it("shows the original save error, retains the draft and can still cancel", async () => {
		const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
		const globals = { window, document, IS_REACT_ACT_ENVIRONMENT: true };
		const prior = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
		Object.assign(globalThis, globals);
		const { createRoot } = await import("react-dom/client");
		const root = createRoot(document.getElementById("root")!);
		const comment = "批注正文";
		const saved: string[] = [];
		try {
			function Harness() {
				const [open, setOpen] = React.useState(true);
				return open && <CitationCommentEditor initial={comment} onDraftChange={() => {}} onSave={(text) => {
					saved.push(text);
					throw new Error("The cited paragraph was removed.");
				}} onCancel={() => setOpen(false)} />;
			}
			await act(async () => root.render(<Harness />));
			const [cancel, save] = Array.from(document.querySelectorAll("button"));
			assert.equal(save!.disabled, false);
			await act(async () => save!.click());
			assert.deepEqual(saved, [comment]);
			assert.equal(document.querySelector("textarea")!.value, comment);
			assert.equal(document.querySelector('[role="alert"]')!.textContent, "The cited paragraph was removed.");
			await act(async () => cancel!.click());
			assert.equal(document.querySelector("textarea"), null);
		} finally {
			await act(async () => root.unmount());
			for (const [key, descriptor] of prior) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});
});
