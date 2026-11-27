import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { ProblemCard } from "../components/practice-cards.tsx";
import { PracticeDock } from "../components/practice-dock.tsx";
import type { PracticeProblemInput } from "../components/practice-bridge-steps.tsx";
import { enSession } from "../components/language/copy-session.ts";

const labels = {
	worked: enSession["lang.bridge.worked"],
	completion: enSession["lang.bridge.completion"],
	yourTurn: enSession["lang.bridge.yourTurn"],
	completePrompt: enSession["lang.bridge.completePrompt"],
	explainStep: enSession["lang.bridge.explainStep"],
	step: (number: number) => enSession["lang.bridge.step"].replace("{n}", String(number)),
	explainPrompt: (number: number) => enSession["lang.bridge.explainPrompt"].replace("{n}", String(number)),
};

const problem = (over: Partial<PracticeProblemInput> = {}) => ({
	statement: "Solve the equation.",
	mode: "worked",
	modelSolution: "COMMITTED_SOLUTION_DO_NOT_RENDER",
	steps: [
		{ move: "Subtract three from both sides.", why: "Equality is preserved by subtraction." },
		{ move: "SECRET_MOVE_DIVIDE_BY_TWO", why: "SECRET_WHY_INVERSE_OPERATION", hidden: true },
		{ move: "Check the original equation.", why: "Substitution verifies the result." },
	],
	...over,
});

const surfaces = {
	card: (input: PracticeProblemInput) => renderToStaticMarkup(
		<ProblemCard part={{ type: "tool-problem", state: "input-available", toolCallId: "p1", input }} />,
	),
	dock: (input: PracticeProblemInput) => renderToStaticMarkup(
		<PracticeDock problemCallId="p1" input={input} expanded onExpand={() => {}} onSubmit={() => {}} />,
	),
};

for (const [surface, render] of Object.entries(surfaces)) {
	describe(`${surface}: practice scaffolding`, () => {
		it("worked shows every move and why, including steps marked hidden", () => {
			const html = render(problem());
			assert.match(html, /Solve the equation\./);
			assert.ok(html.includes(labels.worked));
			for (const step of problem().steps) {
				assert.ok(html.includes(step.move));
				assert.ok(html.includes(step.why));
			}
			assert.ok(!html.includes(labels.yourTurn));
			assert.doesNotMatch(html, /COMMITTED_SOLUTION_DO_NOT_RENDER/);
		});

		it("completion omits hidden moves and reasons from the entire HTML", () => {
			const html = render(problem({ mode: "completion" }));
			const { document } = parseHTML(html);
			assert.ok(html.includes(labels.completion));
			assert.ok(html.includes("Subtract three from both sides."));
			assert.ok(html.includes("Substitution verifies the result."));
			assert.doesNotMatch(html, /SECRET_MOVE|SECRET_WHY|COMMITTED_SOLUTION/);
			const steps = document.querySelectorAll("li[data-step]");
			assert.equal(steps.length, 3);
			assert.ok(steps[1]!.textContent!.includes(labels.step(2)));
			assert.ok(steps[1]!.textContent!.includes(labels.yourTurn));
			assert.ok(steps[1]!.textContent!.includes(labels.completePrompt));
		});

		it("highlights the requested step using one-based numbering and an explicit explanation prompt", () => {
			const html = render(problem({ explainStep: 2 }));
			const { document } = parseHTML(html);
			const highlighted = document.querySelectorAll('[aria-current="step"]');
			assert.equal(highlighted.length, 1);
			assert.equal(highlighted[0]!.getAttribute("data-step"), "2");
			assert.ok(highlighted[0]!.className.includes("bg-primary/10"));
			assert.ok(highlighted[0]!.textContent!.includes(labels.explainPrompt(2)));
		});

		it("highlights a hidden completion slot without revealing its answer", () => {
			const html = render(problem({ mode: "completion", explainStep: 2 }));
			const { document } = parseHTML(html);
			const highlighted = document.querySelector('[aria-current="step"]');
			assert.equal(highlighted?.getAttribute("data-step"), "2");
			assert.ok(highlighted?.textContent?.includes(labels.explainStep));
			assert.ok(highlighted?.textContent?.includes(labels.completePrompt));
			assert.doesNotMatch(html, /SECRET_MOVE|SECRET_WHY/);
		});

		it("renders multiple hidden slots without their contents", () => {
			const html = render(problem({ mode: "completion", steps: problem().steps.map((step) => ({ ...step, hidden: true })) }));
			const { document } = parseHTML(html);
			assert.equal(document.querySelectorAll("li[data-step]").length, 3);
			for (const step of problem().steps) {
				assert.ok(!html.includes(step.move));
				assert.ok(!html.includes(step.why));
			}
		});

		it("does not highlight invalid explanation indexes", () => {
			for (const explainStep of [0, -1, 1.5, 4]) {
				assert.doesNotMatch(render(problem({ explainStep })), /aria-current="step"/);
			}
			const { document } = parseHTML(render(problem({ explainStep: 1 })));
			assert.equal(document.querySelector('[aria-current="step"]')?.getAttribute("data-step"), "1");
		});

		it("independent and legacy modes ignore scaffolding", () => {
			for (const mode of [undefined, "recall", "discrimination", "transfer", "diagnosis", "independent"]) {
				const html = render(problem({ mode, explainStep: 1 }));
				assert.match(html, /Solve the equation\./);
				assert.doesNotMatch(html, /practice-bridge-steps|SECRET_MOVE|SECRET_WHY|COMMITTED_SOLUTION/);
				assert.ok(!html.includes("Subtract three from both sides."));
			}
		});

		it("does not render an empty scaffolding section", () => {
			for (const steps of [undefined, []]) {
				assert.doesNotMatch(render(problem({ steps })), /practice-bridge-steps/);
			}
		});
	});
}

it("the scaffolded dock retains its thinking field and compaction submit gate", () => {
	const html = renderToStaticMarkup(
		<PracticeDock problemCallId="p1" input={problem({ mode: "completion" })} expanded compactionRunning onExpand={() => {}} onSubmit={() => {}} />,
	);
	const { document } = parseHTML(html);
	assert.ok(document.querySelector('[data-testid="practice-thinking-field"] [role="textbox"][data-file-path-input]'));
	assert.ok(document.querySelector('[data-testid="practice-send"]')?.hasAttribute("disabled"));
	assert.match(html, /YOUR THINKING/);
	assert.match(html, /compacting session/);
	assert.doesNotMatch(html, /SECRET_MOVE|SECRET_WHY/);
});

it("the collapsed dock shows only the statement excerpt", () => {
	const html = renderToStaticMarkup(
		<PracticeDock problemCallId="p1" input={problem({ mode: "completion" })} expanded={false} onExpand={() => {}} onSubmit={() => {}} />,
	);
	assert.match(html, /practice-dock-bar|Solve the equation/);
	assert.doesNotMatch(html, /practice-bridge-steps|SECRET_MOVE|SECRET_WHY|COMMITTED_SOLUTION/);
});
