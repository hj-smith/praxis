import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { QuestionDock } from "../components/question-dock.tsx";
import { AnsweredCard } from "../components/answered-card.tsx";
import { DeterministicAnswerInput } from "../components/answer-inputs/deterministic.tsx";
import { buildAnswer, normalizeOptions, type AnswerRequest, type QuestionAnswerData, type QuestionFormDraft, type QuestionData, type QuizToolInput } from "../src/core/question-core.ts";

const role = { type: "check" as const, nodeId: "answer-types" };
const numeric: QuizToolInput = { ...role, question: "How far?", answerType: "numeric", numericAnswer: 100, absoluteTolerance: 2, unit: "m", explanation: "Distance calculation." };
const ordering: QuizToolInput = { ...role, question: "Put these in order.", answerType: "ordering", options: [{ label: "First", value: "a" }, { label: "Second", value: "b" }, { label: "Third", value: "c" }], correctOrder: ["a", "b", "c"], explanation: "Sequence." };
const matching: QuizToolInput = { ...role, question: "Match capitals.", answerType: "matching", leftOptions: [{ label: "France", value: "fr" }, { label: "Italy", value: "it" }], rightOptions: [{ label: "Paris", value: "paris" }, { label: "Rome", value: "rome" }], matchingPairs: [{ left: "fr", right: "paris" }, { left: "it", right: "rome" }], explanation: "Capitals." };
const fill: QuizToolInput = { ...role, question: "{{1}} is the capital of {{2}}.", answerType: "fill_blanks", blanks: [{ id: "1", answers: ["Paris"] }, { id: "2", answers: ["France"] }], explanation: "Capitals." };
const multi: QuizToolInput = { ...role, question: "Select primes.", answerType: "multi", options: [{ label: "Two", value: "2" }, { label: "Three", value: "3" }, { label: "Four", value: "4" }], correctAnswer: ["2", "3"], explanation: "Two and three are prime." };

function draft(response: AnswerRequest): QuestionFormDraft {
	return { selection: { selected: new Set(), otherSelected: false, dontKnow: false }, thinking: "saved reasoning", text: "", other: "", confidenceIndex: 4, response };
}

function dock(input: QuizToolInput, response?: AnswerRequest) {
	return renderToStaticMarkup(<QuestionDock toolName="quiz" toolCallId="render-answer" input={input} expanded onExpand={() => {}} onSubmit={() => {}} initialDraft={response && draft(response)} dictationClaim={false} />);
}

function answered(input: QuizToolInput, response: AnswerRequest): QuestionAnswerData {
	const qd: QuestionData = { id: "render-answer", kind: "quiz", question: input.question, mode: "text", answerType: input.answerType as QuestionData["answerType"], answerSpec: input, options: normalizeOptions(input.options), explanation: input.explanation, createdAt: "2026-11-09" };
	return buildAnswer(qd, response, "quiz");
}

test("numeric dock restores the response, reasoning and confidence without leaking the reference", () => {
	const html = dock(numeric, { numericValue: 99, unit: "m" });
	assert.match(html, /type="number"[^>]*step="any"[^>]*value="99"/);
	assert.match(html, /id="render-answer-unit"[^>]*value="m"/);
	assert.match(html, /saved reasoning/);
	assert.match(html, /90%/);
	assert.match(html, /I don&#x27;t know/);
	assert.match(html, /thinking-field/);
	assert.doesNotMatch(html, /Distance calculation/);
	assert.doesNotMatch(html, /data-kbdrow/);
});

test("multi explicitly renders checkbox rows and retains the legacy choice controls", () => {
	const html = dock(multi);
	assert.equal((html.match(/role="checkbox"/g) ?? []).length, 3);
	assert.match(html, /select all that apply/);
	assert.match(html, /confidence-slider/);
	assert.match(html, /thinking-field/);
});

test("ordering restores the learner order and provides drag and accessible move controls", () => {
	const html = dock(ordering, { orderedValues: ["c", "a", "b"] });
	assert.ok(html.indexOf('data-order-value="c"') < html.indexOf('data-order-value="a"'));
	assert.match(html, /draggable="true"/);
	assert.match(html, /aria-label="Move up: First"/);
	assert.match(html, /aria-label="Move down: First"/);
	assert.match(html, /aria-live="polite"/);
	assert.equal(dock(ordering), dock(ordering), "server render order stays seeded");
});

test("matching and fill blanks render restored responses with associated labels", () => {
	const html = dock(matching, { matches: [{ left: "fr", right: "paris" }] });
	const matchingDoc = parseHTML(html).document;
	const france = matchingDoc.getElementById("render-answer-match-0");
	const italy = matchingDoc.getElementById("render-answer-match-1");
	assert.equal(france?.getAttribute("aria-label"), "Match for: France");
	assert.equal(italy?.getAttribute("aria-label"), "Match for: Italy");
	assert.equal(france?.textContent, "Paris");
	assert.doesNotMatch(italy?.textContent ?? "", /Paris/);
	const blanks = dock(fill, { blanks: [{ id: "1", value: "Paris" }, { id: "2", value: "France" }] });
	assert.match(blanks, /for="render-answer-blank-1"/);
	assert.match(blanks, /value="Paris"/);
	assert.match(blanks, /value="France"/);
});

test("answered numeric, ordering, matching and blanks show the response, score and reference", () => {
	const cases: [QuizToolInput, AnswerRequest, RegExp][] = [
		[numeric, { numericValue: 90, unit: "m" }, /Your answer · 90 m · Reference: 100 m/],
		[ordering, { orderedValues: ["c", "b", "a"] }, /Position 1: you placed Third · Reference: First/],
		[matching, { matches: [{ left: "fr", right: "rome" }, { left: "it", right: "paris" }] }, /France: you matched Rome · Reference: Paris/],
		[fill, { blanks: [{ id: "1", value: "Lyon" }, { id: "2", value: "France" }] }, /Blank 1: you entered Lyon · Reference: Paris/],
	];
	for (const [input, response, feedback] of cases) {
		const html = renderToStaticMarkup(<AnsweredCard answer={answered(input, response)} input={input} />);
		assert.match(html, /Score:/);
		assert.match(html, /Reference answer and criteria/);
		assert.match(html, feedback);
		assert.match(html, /answer-assessment/);
	}
});

test("multi answered card keeps choice marks and adds partial assessment", () => {
	const answer: QuestionAnswerData = { kind: "quiz", answerType: "multi", questionText: multi.question, dontKnow: false, correct: false, options: [{ index: 1, label: "Two" }, { index: 2, label: "Three" }, { index: 3, label: "Four" }], answers: [{ index: 1, value: "2", label: "Two" }], correctIndices: [1, 2], response: { values: ["2"] }, assessment: { score: 1, maxScore: 2, feedback: ["Missing selection: Three."] }, answeredAt: "2026-11-09" };
	const html = renderToStaticMarkup(<AnsweredCard answer={answer} input={multi} />);
	assert.match(html, /data-mark="check"/);
	assert.match(html, /Score: 1 \/ 2/);
	assert.match(html, /You missed Three/);
});

test("fill-in prompts keep formulas and render saved blank states and alternatives", () => {
	const input: QuizToolInput = { ...fill, question: "For blank{{1}}, solve $x={{2}}$. An example template is `{{1}}`.", blanks: [{ id: "1", answers: ["Paris", "$x+1$"] }, { id: "2", answers: ["4"] }] };
	const pending = parseHTML(dock(input)).document;
	assert.match(pending.querySelector('[data-question-blank="1"]')?.textContent ?? "", /Blank 1/);
	assert.match(pending.querySelector('.katex')?.textContent ?? "", /Blank\s2/);
	assert.equal(pending.querySelector('code[data-streamdown="inline-code"]')?.textContent, "{{1}}");

	const answer = answered(input, { blanks: [{ id: "1", value: "Paris" }, { id: "2", value: "3" }] });
	delete answer.assessment!.items;
	const saved = parseHTML(renderToStaticMarkup(<AnsweredCard answer={answer} />)).document;
	assert.equal(saved.querySelector('[data-question-blank="1"]')?.textContent, "Blank 1 · Paris · Correct");
	assert.match(saved.querySelector('[data-testid="answer-assessment"]')?.textContent ?? "", /Blank 2: you entered 3 · Reference: 4/);
	assert.equal(saved.querySelector('[data-testid="answer-reference"] summary')?.textContent, "Also accepted");
	assert.ok(saved.querySelector('[data-testid="answer-reference"] details .katex'));
	const different = answered(input, { blanks: [{ id: "1", value: "Lyon" }, { id: "2", value: "4" }] });
	const twins = parseHTML(renderToStaticMarkup(<><AnsweredCard answer={answer} /><AnsweredCard answer={different} /></>)).document;
	assert.deepEqual([...twins.querySelectorAll('[data-question-blank="1"]')].map((node) => node.textContent), ["Blank 1 · Paris · Correct", "Blank 1 · Lyon · Incorrect"]);
});

test("all submitted open formats await model review and preserve the answer", () => {
	for (const type of ["short_text", "formula", "code", "sketch"] as const) {
		const input: QuizToolInput = { ...role, question: "Explain it.", answerType: type, referenceAnswer: "Reference with grading criteria.", explanation: "Explain." };
		const response: AnswerRequest = type === "sketch" ? { sketch: { mimeType: "image/png", data: "aGVsbG8=", width: 960, height: 540 } } : { text: "  x = 1\n    return x\n" };
		const html = renderToStaticMarkup(<AnsweredCard answer={answered(input, response)} input={input} />);
		assert.match(html, /Awaiting review/);
		assert.doesNotMatch(html, />incorrect</);
		assert.match(html, /Reference with grading criteria/);
		if (type === "code") assert.match(html, /<code>  x = 1\n    return x\n<\/code>/);
		if (type === "formula") assert.match(html, /katex/);
		if (type === "sketch") assert.match(html, /data:image\/png;base64,aGVsbG8=/);
	}
});

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
Object.assign(dom.document, { oninput: null });
Object.defineProperty(dom.window.HTMLTextAreaElement.prototype, "defaultValue", {
	configurable: true,
	get(this: HTMLTextAreaElement) { return this.textContent; },
	set(this: HTMLTextAreaElement, value: string) { this.textContent = value; },
});
Object.defineProperty(dom.window.HTMLCanvasElement.prototype, "getContext", { value: () => ({
	fillStyle: "", fillRect() {}, drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(960 * 540 * 4) }),
}) });
const { createRoot } = await import("react-dom/client");

function keyEvent(key: string, altKey = false) {
	const event = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
	Object.assign(event, { key, altKey, shiftKey: false, metaKey: false, ctrlKey: false });
	return event;
}

test("ordering moves by buttons, Alt arrows and drag/drop", async () => {
	const host = document.createElement("div"); document.body.append(host);
	const root = createRoot(host);
	let response: AnswerRequest = { orderedValues: ["a", "b", "c"] };
	const render = () => root.render(<DeterministicAnswerInput input={ordering} value={response} onChange={(next) => { response = next; render(); }} idPrefix="order-interaction" />);
	try {
		await act(async () => render());
		await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Move down: First"]')!.click());
		assert.deepEqual(response.orderedValues, ["b", "a", "c"]);
		await act(async () => host.querySelector('[data-order-value="a"]')!.dispatchEvent(keyEvent("ArrowUp", true)));
		assert.deepEqual(response.orderedValues, ["a", "b", "c"]);
		const transfer = new Map<string, string>();
		const dataTransfer = { setData: (type: string, value: string) => transfer.set(type, value), getData: (type: string) => transfer.get(type)!, effectAllowed: "" };
		await act(async () => {
			const start = new dom.window.Event("dragstart", { bubbles: true }); Object.assign(start, { dataTransfer });
			host.querySelector('[data-order-value="c"]')!.dispatchEvent(start);
			const drop = new dom.window.Event("drop", { bubbles: true, cancelable: true }); Object.assign(drop, { dataTransfer });
			host.querySelector('[data-order-value="a"]')!.dispatchEvent(drop);
		});
		assert.deepEqual(response.orderedValues, ["c", "a", "b"]);
	} finally { await act(async () => root.unmount()); host.remove(); }
});

test("rich dock uses native Tab and Enter and saves structured draft on submit", async () => {
	const host = document.createElement("div"); document.body.append(host);
	const root = createRoot(host);
	let submitted: QuestionAnswerData | undefined;
	let saved: QuestionFormDraft | undefined;
	try {
		await act(async () => root.render(<QuestionDock toolName="quiz" toolCallId="native-order" input={ordering} expanded onExpand={() => {}} onSubmit={(answer) => { submitted = answer; }} onSaveDraft={(value) => { saved = value; }} initialDraft={draft({ orderedValues: ["c", "a", "b"] })} dictationClaim={false} />));
		const thinking = host.querySelector('[data-testid="thinking-field"] [data-file-path-input]')!;
		const enter = keyEvent("Enter"); const tab = keyEvent("Tab");
		await act(async () => { thinking.dispatchEvent(enter); thinking.dispatchEvent(tab); });
		assert.equal(enter.defaultPrevented, false, "Enter stays a newline");
		assert.equal(tab.defaultPrevented, false, "Tab keeps native focus navigation");
		assert.equal(submitted, undefined);
		await act(async () => host.querySelector('[data-testid="confidence-slider"]')!.dispatchEvent(keyEvent("ArrowLeft")));
		await act(async () => host.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
		assert.deepEqual(submitted!.response!.orderedValues, ["c", "a", "b"]);
		assert.equal(submitted!.thinking, "saved reasoning");
		assert.equal(submitted!.confidence, 70);
		assert.deepEqual(saved!.response!.orderedValues, ["c", "a", "b"]);
	} finally { await act(async () => root.unmount()); host.remove(); }
});

test("every new non-choice type can submit dontKnow with reasoning and no confidence", async () => {
	const host = document.createElement("div"); document.body.append(host);
	const root = createRoot(host);
	const inputs = [numeric, ordering, matching, fill, ...(["short_text", "formula", "code", "sketch"] as const).map((answerType): QuizToolInput => ({ ...role, question: "Open question", answerType, referenceAnswer: "Reference", explanation: "Explanation" }))];
	try {
		for (const input of inputs) {
			let submitted: QuestionAnswerData | undefined;
			await act(async () => root.render(<QuestionDock key={input.answerType} toolName="probe" toolCallId={`skip-${input.answerType}`} input={input} expanded onExpand={() => {}} onSubmit={(value) => { submitted = value; }} initialDraft={draft({})} dictationClaim={false} />));
			await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="dont-know-option"]')!.click());
			assert.equal(host.querySelector<HTMLInputElement>('[data-testid="confidence-slider"]')!.disabled, true);
			await act(async () => host.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
			assert.equal(submitted!.dontKnow, true, input.answerType);
			assert.equal(submitted!.confidence, undefined, input.answerType);
			assert.equal(submitted!.thinking, "saved reasoning", input.answerType);
		}
	} finally { await act(async () => root.unmount()); host.remove(); }
});

test("code dock restores and submits exact whitespace and preserves native multiline Enter", async () => {
	const host = document.createElement("div"); document.body.append(host);
	const root = createRoot(host);
	const text = "  def answer():\n    return 42\n\n";
	const input: QuizToolInput = { ...role, question: "Implement it.", answerType: "code", language: "python", referenceAnswer: "Return 42.", explanation: "Implementation." };
	let submitted: QuestionAnswerData | undefined;
	try {
		await act(async () => root.render(<QuestionDock toolName="quiz" toolCallId="code-draft" input={input} expanded onExpand={() => {}} onSubmit={(value) => { submitted = value; }} initialDraft={draft({ text })} dictationClaim={false} />));
		assert.equal(host.querySelector<HTMLTextAreaElement>("textarea")!.value, text);
		const enter = keyEvent("Enter");
		await act(async () => host.querySelector("textarea")!.dispatchEvent(enter));
		assert.equal(enter.defaultPrevented, false);
		assert.equal(submitted, undefined);
		await act(async () => host.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
		assert.equal(submitted!.text, text);
		assert.equal(submitted!.response!.text, text);
		assert.equal(submitted!.correct, undefined);
	} finally { await act(async () => root.unmount()); host.remove(); }
});
