import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { createRoot } from "react-dom/client";
import { CitationActionsContext, CitationChip } from "../components/citation-chip.tsx";
import type { CitationEditTarget } from "../components/citation-actions.ts";
import { PathText } from "../components/file-path-chip.tsx";
import { PATH_SOURCE_ATTRIBUTE } from "../components/path-input-dom.ts";
import { PathInput } from "../components/path-input.tsx";
import { collectCitations, serializeCitation } from "../src/core/citations.ts";
import { CitationCommentPopover } from "../components/citation-comment-popover.tsx";
import { InteractionLayersProvider, useInteractionLayers, type InteractionLayersController } from "../components/interaction-layers.tsx";
import { installModalDom } from "./modal-dom.ts";

const citation = { version: 1 as const, chatId: "chat", messageId: "teacher", text: "A public quotation", start: 0, end: 18, prefix: "", suffix: "" };
const link = serializeCitation(citation);
interface Fixture {
	controller: InteractionLayersController;
	dismissals(): number;
	escape(target?: HTMLElement): Promise<Event>;
	cover(): Promise<() => Promise<void>>;
	input(): HTMLDivElement;
	setInput(value: string): Promise<void>;
	typeComment(value: string): Promise<void>;
	reopen(content: string): Promise<void>;
}
async function fixture(run: (f: Fixture) => Promise<void>, comment = false) {
	const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
	Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
	const textarea = dom.window.HTMLTextAreaElement.prototype;
	const defaultValue = Object.getOwnPropertyDescriptor(textarea, "defaultValue");
	Object.defineProperty(textarea, "defaultValue", { configurable: true, get() { return this.textContent; }, set(text) { this.textContent = text; } });
	Object.assign(dom.window, { getSelection: () => ({ anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0, rangeCount: 0 }) });
	const globals = { React, window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, IS_REACT_ACT_ENVIRONMENT: true };
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	const restoreModalDom = installModalDom(dom);
	let controller!: InteractionLayersController;
	let dismissals = 0;
	const input = React.createRef<HTMLDivElement>();
	let setInput!: (value: string) => void;
	let reopen!: (content: string) => void;
	function Harness() {
		controller = useInteractionLayers();
		const [value, setValue] = React.useState(link);
		const [saved, setSaved] = React.useState<string>();
		const [target, setTarget] = React.useState<CitationEditTarget | null>({ citation, start: 0, link });
		setInput = setValue;
		reopen = content => { setSaved(content); setValue(content); };
		if (!comment) return <CitationChip citation={citation} variant="transcript" />;
		return <CitationActionsContext.Provider value={{ editComment: (c, source) => setTarget({ citation: c, ...source, input: input.current! }) }}>
			{saved && <div data-testid="saved-message"><PathText text={saved} /></div>}
			<PathInput key={saved ? "reopened" : "draft"} ref={input} value={value} onValueChange={setValue} />
			{target && <CitationCommentPopover target={target} transcript={null} composer={() => input.current}
				onClose={() => { dismissals++; setTarget(null); }} onSend={() => {}} />}
		</CitationActionsContext.Provider>;
	}
	const root = createRoot(document.getElementById("root")!);
	try {
		await act(async () => root.render(<InteractionLayersProvider><Harness /></InteractionLayersProvider>));
		await run({ controller, dismissals: () => dismissals,
			input: () => input.current!,
			setInput: value => act(async () => setInput(value)),
			reopen: content => act(async () => reopen(content)),
			async typeComment(value) {
				const area = document.querySelector("textarea")!;
				// Drive the controlled textarea through React's change handler. LinkeDOM
				// does not reproduce native input tracking in this React portal.
				const propsKey = Object.keys(area).find(key => key.startsWith("__reactProps$"));
				assert.ok(propsKey);
				const props = (area as unknown as Record<string, { onChange(event: { target: { value: string } }): void }>)[propsKey]!;
				await act(async () => props.onChange({ target: { value } }));
			},
			async escape(target) {
				const event = Object.assign(new dom.window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
				await act(async () => { controller.captureKeyDown(event as KeyboardEvent); (target ?? document).dispatchEvent(event); });
				return event;
			},
			async cover() {
				const covering = document.createElement("div"); document.body.append(covering);
				let retire!: () => void;
				await act(async () => { retire = controller.register({ id: "cover", kind: "modal", rootRef: { current: covering }, ownerId: null, onClose: () => "blocked" }); });
				await act(async () => covering.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true })));
				assert.equal(dismissals, 0, "a covering modal's outside click cannot dismiss the underlying citation editor");
				return async () => { await act(async () => retire()); covering.remove(); };
			},
		});
	} finally {
		await act(async () => root.unmount()); restoreModalDom();
		if (defaultValue) Object.defineProperty(textarea, "defaultValue", defaultValue);
		else Reflect.deleteProperty(textarea, "defaultValue");
		for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
	}
}

const clickButton = async (label: string) => {
	const button = [...document.querySelectorAll("button")].find(button => button.textContent === label || button.getAttribute("aria-label") === label)!;
	assert.ok(button, `Missing button ${label}`);
	await act(async () => button.click());
};

const inputLink = (input: HTMLElement) => input.querySelector(`[${PATH_SOURCE_ATTRIBUTE}]`)?.getAttribute(PATH_SOURCE_ATTRIBUTE) ?? "";

test("a 20,000-character comment saves, displays after session reopen and remains editable in the composer", async t => fixture(async f => {
	const text = "学".repeat(20_000);
	await f.typeComment(text);
	await clickButton("Save");
	const source = inputLink(f.input());
	assert.ok(collectCitations(source)[0]?.citation.comment === text, "the full comment was written into the link");
	assert.equal(f.dismissals(), 1);

	const { chatStore } = await import("../src/store/chats.ts");
	const session = chatStore.createChat("Long citation regression");
	t.after(() => chatStore.deleteChat(session.id));
	chatStore.saveMessages(session.id, [{ id: "user", role: "user", content: source, timestamp: 1 }]);
	const saved = chatStore.getChat(session.id)?.messages[0]?.content;
	assert.equal(saved, source);
	await f.reopen(saved as string);
	const transcriptChip = document.querySelector<HTMLButtonElement>('[data-testid="saved-message"] [data-testid="citation-chip"] button')!;
	assert.ok(transcriptChip);
	await act(async () => transcriptChip.click());
	assert.ok(document.querySelector('[data-testid="citation-quote-card"] p')?.textContent === text, "the reopened message shows the full comment");
	await act(async () => transcriptChip.click());
	await clickButton("Edit citation comment");
	assert.ok(document.querySelector("textarea")?.value === text, "the editor reopens with the full comment");
	const revised = `${text}补充`;
	await f.typeComment(revised);
	await clickButton("Save");
	assert.ok(collectCitations(inputLink(f.input()))[0]?.citation.comment === revised, "the revised comment was saved");
}, true));

test("a missing source reports why saving failed and keeps the draft available for retry", async () => fixture(async f => {
	await f.typeComment("保留这段批注");
	await f.setInput("引用已移除后的文字");
	await clickButton("Save");
	assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /citation.*(?:could not|no longer|not be).*input/i);
	assert.equal(document.querySelector("textarea")?.value, "保留这段批注");
	assert.equal(f.dismissals(), 0);
	await act(async () => document.body.dispatchEvent(new window.Event("pointerdown", { bubbles: true })));
	assert.equal(document.querySelector("textarea")?.value, "保留这段批注");
	assert.equal(f.dismissals(), 0);
	await f.setInput(link);
	await clickButton("Save");
	assert.equal(f.dismissals(), 1);
	assert.equal(collectCitations(inputLink(f.input()))[0]?.citation.comment, "保留这段批注");
}, true));

test("an update during composition explains the failure and allows cancellation", async () => fixture(async f => {
	await f.typeComment("批注草稿");
	await act(async () => f.input().dispatchEvent(new window.Event("compositionstart", { bubbles: true })));
	await clickButton("Save");
	assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", /input method|composition/i);
	assert.equal(document.querySelector("textarea")?.value, "批注草稿");
	assert.equal(inputLink(f.input()), link);
	await clickButton("Cancel");
	assert.equal(f.dismissals(), 1);
}, true));

test("a citation comment popup respects the current Escape owner and survives keys targeting its covered field", async () => fixture(async f => {
	assert.equal(f.controller.getTopLayer()?.kind, "popup");
	const area = document.querySelector<HTMLTextAreaElement>("textarea")!;
	const uncover = await f.cover();
	await f.escape(area);
	assert.equal(f.dismissals(), 0);
	await uncover();
	await f.escape();
	assert.equal(f.dismissals(), 1);
	assert.equal(document.querySelector("[data-testid='citation-comment-popover']"), null);
}, true));

test("the sent citation quote card has a real Escape owner; a covering modal cannot close it", async () => fixture(async f => {
	await act(async () => document.querySelector<HTMLButtonElement>("[data-testid='citation-chip'] button")!.click());
	assert.equal(f.controller.getTopLayer()?.kind, "popup");
	assert.ok(document.querySelector("[data-testid='citation-quote-card']"));
	const uncover = await f.cover();
	await f.escape();
	assert.ok(document.querySelector("[data-testid='citation-quote-card']"));
	await uncover();
	const escape = await f.escape();
	assert.equal(escape.defaultPrevented, true);
	assert.equal(document.querySelector("[data-testid='citation-quote-card']"), null);
	assert.equal(f.controller.getTopLayer(), null);
}));
