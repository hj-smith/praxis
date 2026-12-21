import React, { act } from "react";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { AnsweredCard } from "../components/answered-card.tsx";
import { AppearanceProvider } from "../components/settings/appearance.tsx";
import { applyExpandByDefault, toggleAllDisclosures } from "../components/disclosure-store.ts";
import { buildAnswer, type QuestionData } from "../src/core/question-core.ts";
import { DEFAULT_THEME } from "../src/core/themes.ts";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	React, window: dom.window, document: dom.document, Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true,
});

afterEach(() => {
	applyExpandByDefault("why", false);
});

const quizAnswer = buildAnswer({
	id: "q1",
	kind: "quiz",
	question: "What is 2+2?",
	mode: "single-select",
	options: [{ label: "4", value: "4" }, { label: "5", value: "5" }],
	correctIndices: [1],
	explanation: "Two plus two equals four.",
	createdAt: "2026-01-01T00:00:00Z",
}, { values: ["4"] }, "quiz");

const recallAnswer = buildAnswer({
	id: "r1",
	kind: "explain",
	question: "State the chain rule.",
	mode: "text",
	options: [],
	committedAnswer: "Derivative of outer times derivative of inner.",
	createdAt: "2026-01-01T00:00:00Z",
}, { text: "Outer times inner." }, "recall");

const explainAnswer = buildAnswer({
	id: "e1",
	kind: "explain",
	question: "Why does the null result matter?",
	mode: "text",
	options: [],
	committedAnswer: "It ruled out a stationary luminiferous aether.",
	createdAt: "2026-01-01T00:00:00Z",
}, { text: "No aether wind." }, "explain");

test("recall and explain reference answers start collapsed and toggle together with quiz Why via Ctrl+Y", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () => root.render(
			<AppearanceProvider initialAppearance={{ expandByDefault: { why: false } }} initialTheme={DEFAULT_THEME}>
				<AnsweredCard answer={quizAnswer} />
				<AnsweredCard answer={recallAnswer} />
				<AnsweredCard answer={explainAnswer} />
			</AppearanceProvider>,
		));
		const answerBoxes = host.querySelectorAll('[data-testid="tucked-answer"]');
		assert.equal(answerBoxes.length, 2);
		for (const box of answerBoxes) {
			assert.equal(box.querySelector("button")?.getAttribute("aria-expanded"), "false");
		}
		assert.ok(!host.textContent?.includes("Derivative of outer"));
		assert.ok(!host.textContent?.includes("luminiferous aether"));

		// Individual click opens only that recall card
		await act(async () => { answerBoxes[0]!.querySelector("button")!.click(); });
		assert.equal(answerBoxes[0]!.querySelector("button")?.getAttribute("aria-expanded"), "true");
		assert.equal(answerBoxes[1]!.querySelector("button")?.getAttribute("aria-expanded"), "false");
		assert.ok(host.textContent?.includes("Derivative of outer"));

		// Ctrl+Y toggles all Why & reference answers open together
		await act(async () => { toggleAllDisclosures("why", false); });
		assert.equal(host.querySelector('[data-testid="tucked-explanation"] button')?.getAttribute("aria-expanded"), "true");
		for (const box of answerBoxes) {
			assert.equal(box.querySelector("button")?.getAttribute("aria-expanded"), "true");
		}
		assert.ok(host.textContent?.includes("luminiferous aether"));

		// Second Ctrl+Y collapses all together
		await act(async () => { toggleAllDisclosures("why", false); });
		assert.equal(host.querySelector('[data-testid="tucked-explanation"] button')?.getAttribute("aria-expanded"), "false");
		for (const box of answerBoxes) {
			assert.equal(box.querySelector("button")?.getAttribute("aria-expanded"), "false");
		}
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

test("expandByDefault.why starts recall and explain reference answers expanded", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () => root.render(
			<AppearanceProvider initialAppearance={{ expandByDefault: { why: true } }} initialTheme={DEFAULT_THEME}>
				<AnsweredCard answer={recallAnswer} />
				<AnsweredCard answer={explainAnswer} />
			</AppearanceProvider>,
		));
		const answerBoxes = host.querySelectorAll('[data-testid="tucked-answer"]');
		assert.equal(answerBoxes.length, 2);
		for (const box of answerBoxes) {
			assert.equal(box.querySelector("button")?.getAttribute("aria-expanded"), "true");
		}
		assert.ok(host.textContent?.includes("Derivative of outer"));
		assert.ok(host.textContent?.includes("luminiferous aether"));
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});
