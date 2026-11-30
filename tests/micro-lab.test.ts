import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import React, { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { parseHTML } from "linkedom";

import {
	BUILTIN_MICRO_LABS,
	MathExpressionError,
	comparePredictionCurve,
	defaultParameterValues,
	evaluateMathExpression,
	evaluateMicroLabSecondarySeries,
	evaluateMicroLabSeries,
	localizeMicroLabSpec,
	parseMathExpression,
	synthesizeMicroLabForNode,
	validateMicroLabSpec,
	type MicroLabCompletionPayload,
	type MicroLabSpec,
} from "../src/core/micro-lab.ts";
import { microLabTool } from "../src/agent/tools/micro-lab.ts";
import { createOrResolveMicroLab, microLabPostResponse } from "../src/server/micro-lab.ts";
import { GET as microLabGet, POST as microLabPost } from "../app/api/micro-lab/route.ts";
import { I18nProvider } from "../lib/i18n/provider.tsx";
import { MicroLabCard, MicroLabWorkbench } from "../components/micro-lab-card.tsx";

(globalThis as Record<string, unknown>).React = React;

describe("Micro-Lab Math Engine & Expression Parser", () => {
	it("handles operator precedence, unary minus vs power, right-associative exponentiation, and ternaries", () => {
		// -x^2 must parse as -(x^2), so at x = 3 it equals -9 (not +9)
		assert.equal(evaluateMathExpression("-x^2", { x: 3 }), -9);
		assert.ok(Math.abs(evaluateMathExpression("exp(-x^2)", { x: 2 }) - Math.exp(-4)) < 1e-12);

		// Right-associative power: 2^3^2 = 2^(3^2) = 512, and unary minus in exponent: 2^-3 = 0.125
		assert.equal(evaluateMathExpression("2^3^2", {}), 512);
		assert.equal(evaluateMathExpression("2^-3", {}), 0.125);

		// Ternary conditional + logical comparisons
		const piecewise = "x < 0.4 ? 0 : (x <= 0.8 && k > 1 ? k * (x - 0.4) : k * 0.4)";
		assert.equal(evaluateMathExpression(piecewise, { x: 0.2, k: 2 }), 0);
		assert.ok(Math.abs(evaluateMathExpression(piecewise, { x: 0.6, k: 2 }) - 0.4) < 1e-12);
		assert.ok(Math.abs(evaluateMathExpression(piecewise, { x: 0.95, k: 2 }) - 0.8) < 1e-12);
	});

	it("evaluates scientific functions and constants without overflow NaN", () => {
		assert.ok(Math.abs(evaluateMathExpression("sin(pi / 2) + ln(e)", {}) - 2) < 1e-12);
		assert.equal(evaluateMathExpression("clamp(15, 0, 10)", {}), 10);
		assert.equal(evaluateMathExpression("step(-0.01)", {}), 0);
		assert.equal(evaluateMathExpression("step(0)", {}), 1);
		assert.equal(evaluateMathExpression("logistic(1000)", {}), 1);
		assert.equal(evaluateMathExpression("logistic(-1000)", {}), 0);
		assert.equal(evaluateMathExpression("logistic(0)", {}), 0.5);
		assert.ok(
			Math.abs(
				evaluateMathExpression(
					"prior * likelihood / (prior * likelihood + (1 - prior) * falseAlarm)",
					{ prior: 0.1, likelihood: 0.9, falseAlarm: 0.09 },
				) -
					0.09 / (0.09 + 0.081),
			) < 1e-12,
		);
	});

	it("rejects malformed expressions, unknown functions, and wrong arities with MathExpressionError", () => {
		assert.throws(() => parseMathExpression(""), MathExpressionError);
		assert.throws(() => parseMathExpression("x + * 2"), MathExpressionError);
		assert.throws(() => parseMathExpression("evilEval(x)"), MathExpressionError);
		assert.throws(() => parseMathExpression("clamp(x, 0)"), MathExpressionError);
		assert.throws(() => parseMathExpression("(x + 1"), MathExpressionError);
	});

	it("safely clamps division-by-zero and singular points to finite numbers in evaluateMicroLabSeries", () => {
		const singularSpec: MicroLabSpec = {
			id: "singular-check",
			title: "Singularity Safety",
			phenomenon: "Test 1/(x - 0.5) and 0/0",
			predictionPrompt: "Predict",
			explanation: "Explain",
			axes: { xLabel: "x", xMin: 0, xMax: 1, yLabel: "y", yMin: -10, yMax: 10 },
			parameters: [{ id: "c", label: "c", min: 0, max: 2, step: 0.1, defaultValue: 0.5 }],
			model: { expression: "(x - c) / (x - c) + 1 / (x - c)" },
		};
		// Odd sample count hits x = 0.5 exactly where 0/0 (NaN) and 1/0 (Infinity) occur
		const pts = evaluateMicroLabSeries(singularSpec, { c: 0.5 }, 101);
		assert.equal(pts.length, 101);
		for (const pt of pts) {
			assert.ok(Number.isFinite(pt.x), `x must be finite, got ${pt.x}`);
			assert.ok(Number.isFinite(pt.y), `y must be finite, got ${pt.y}`);
		}
	});
});

describe("Prediction Curve Comparison Metrics", () => {
	const epoxy = BUILTIN_MICRO_LABS[0]!;
	const sim = evaluateMicroLabSeries(epoxy, defaultParameterValues(epoxy), 120);
	const ySpan = epoxy.axes.yMax - epoxy.axes.yMin;

	it("scores a closely matching curve as aligned with high correlation and small RMSE", () => {
		const drawn = sim.filter((_, idx) => idx % 4 === 0).map((p) => ({ x: p.x, y: p.y + 0.4 }));
		const cmp = comparePredictionCurve(drawn, sim, ySpan, {
			markedInflectionX: 0.58,
			locale: "zh-CN",
		});
		assert.equal(cmp.verdict, "aligned");
		assert.ok(cmp.shapeCorrelation > 0.98, `expected high r, got ${cmp.shapeCorrelation}`);
		assert.ok(cmp.normalizedRmse < 0.03, `expected low rmse, got ${cmp.normalizedRmse}`);
		assert.ok(cmp.markedInflectionDeltaX !== null && Math.abs(cmp.markedInflectionDeltaX) < 0.15);
		assert.ok(!/太棒了|完美|天才/.test(cmp.diagnostic), "diagnostics must stay honest, never fake praise");
	});

	it("scores an opposite-trend curve as inverted_intuition and locates maxGapRegion", () => {
		const inverted = sim.map((p) => ({ x: p.x, y: epoxy.axes.yMax - p.y * 1.5 }));
		const cmp = comparePredictionCurve(inverted, sim, ySpan, { locale: "en" });
		assert.equal(cmp.verdict, "inverted_intuition");
		assert.ok(cmp.shapeCorrelation < -0.9, `expected negative r, got ${cmp.shapeCorrelation}`);
		assert.ok(cmp.normalizedRmse > 0.3);
		assert.ok(cmp.maxGapRegion.maxAbsDeltaY > 10);
		assert.match(cmp.diagnostics.en, /opposite/i);
	});

	it("scores a naive linear-from-zero epoxy prediction as partial and detects inflection offset", () => {
		const maxSimY = sim[sim.length - 1]!.y;
		const naiveLinear = [
			{ x: 0, y: 0 },
			{ x: 0.5, y: maxSimY * 0.5 },
			{ x: 1, y: maxSimY },
		];
		const cmp = comparePredictionCurve(naiveLinear, sim, ySpan);
		assert.ok(cmp.shapeCorrelation > 0.5);
		assert.ok(cmp.normalizedRmse > 0.05);
		assert.ok(cmp.maxGapRegion.xCenter > 0.2 && cmp.maxGapRegion.xCenter < 0.85);
	});
});

describe("Built-in Presets, Node Synthesis, Tool & Route API", () => {
	it("validates all 4 built-in presets and their zh-CN / en localizations", () => {
		assert.equal(BUILTIN_MICRO_LABS.length, 4);
		const expectedIds = [
			"epoxy-cure-stress",
			"bayes-posterior-shift",
			"le-chatelier-relaxation",
			"arrhenius-diffusion-regime",
		];
		assert.deepEqual(
			BUILTIN_MICRO_LABS.map((s) => s.id),
			expectedIds,
		);

		for (const preset of BUILTIN_MICRO_LABS) {
			const validation = validateMicroLabSpec(preset);
			assert.equal(validation.ok, true, `Preset ${preset.id} failed: ${validation.problems.join("; ")}`);

			const primary = evaluateMicroLabSeries(preset, defaultParameterValues(preset), 120);
			assert.equal(primary.length, 120);
			assert.ok(primary.every((p) => Number.isFinite(p.y)));

			const secondary = evaluateMicroLabSecondarySeries(preset, defaultParameterValues(preset), 120);
			assert.ok(secondary && secondary.length === 120 && secondary.every((p) => Number.isFinite(p.y)));

			const enSpec = localizeMicroLabSpec(preset, "en");
			const zhSpec = localizeMicroLabSpec(preset, "zh-CN");
			assert.notEqual(enSpec.title, zhSpec.title);
		}
	});

	it("synthesizes domain-matched and fallback Micro-Labs deterministically from proposition nodes", () => {
		const cureLab = synthesizeMicroLabForNode(
			{ id: "n_cure", name: "Gelation point", statement: "Epoxy cure stress stays zero before gelation" },
			"en",
		);
		assert.ok(cureLab.id.startsWith("epoxy-cure-stress--"));
		assert.ok(cureLab.anchorNodeIds?.includes("n_cure"));

		const bayesLab = synthesizeMicroLabForNode(
			{ id: "n_bayes", name: "先验概率", statement: "低基础率下假阳性主导后验概率" },
			"zh-CN",
		);
		assert.ok(bayesLab.id.startsWith("bayes-posterior-shift--"));

		const genericLab = synthesizeMicroLabForNode(
			{ id: "n_cognitive", name: "Working Memory Load", statement: "Excessive context degrades synthesis" },
			"en",
		);
		assert.equal(validateMicroLabSpec(genericLab).ok, true);
		assert.deepEqual(genericLab.anchorNodeIds, ["n_cognitive"]);
	});

	it("validates specs in microLabTool() and returns helpful diagnostics on invalid expressions", async () => {
		const tool = microLabTool();
		const validResult = await tool.execute("call-ok", BUILTIN_MICRO_LABS[1]!);
		assert.equal(validResult.isError, undefined);
		assert.equal((validResult.details as { kind: string }).kind, "micro_lab");

		const unknownVarSpec = {
			...BUILTIN_MICRO_LABS[1]!,
			model: { expression: "x * nonexistent_param" },
		};
		const errUnknown = await tool.execute("call-bad-var", unknownVarSpec as MicroLabSpec);
		assert.equal(errUnknown.isError, true);
		assert.match((errUnknown.content[0] as { text: string }).text, /nonexistent_param/);

		const divZeroSpec = {
			...BUILTIN_MICRO_LABS[1]!,
			model: { expression: "1 / 0" },
		};
		const errNonFinite = await tool.execute("call-div0", divZeroSpec as MicroLabSpec);
		assert.equal(errNonFinite.isError, true);
		assert.match((errNonFinite.content[0] as { text: string }).text, /non-finite/i);
	});

	it("serves presets and generated labs, and reports invalid model output", async () => {
		const getRes = await microLabGet(new Request("http://localhost/api/micro-lab?language=en"));
		assert.equal(getRes.status, 200);
		const list = (await getRes.json()) as MicroLabSpec[];
		assert.equal(list.length, 4);
		assert.match(list[0]!.title, /Epoxy/i);

		const postRes = await microLabPost(
			new Request("http://localhost/api/micro-lab", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					topic: "Arrhenius catalytic diffusion limit",
					statement: "Surface reaction becomes mass-transfer limited at high T",
					language: "en",
				}),
			}),
		);
		assert.equal(postRes.status, 200);
		const postPayload = (await postRes.json()) as { ok: boolean; spec: MicroLabSpec; source: string };
		assert.equal(postPayload.ok, true);
		assert.equal(postPayload.source, "synthesized");
		assert.ok(postPayload.spec.id.startsWith("arrhenius-diffusion-regime--"));

		// Verify both successful generation and invalid model output.
		const generated = await createOrResolveMicroLab(
			{ topic: "Damped Oscillator", statement: "Amplitude decays exponentially", language: "en", generate: true },
			{
				authorWithModel: async () => ({
					id: "damped-osc",
					title: "Underdamped Envelope Decay",
					phenomenon: "Spring-mass damper response",
					predictionPrompt: "Draw displacement x(t)",
					explanation: "Exponential envelope modulates cosine oscillation.",
					axes: { xLabel: "Time t", xUnit: "s", xMin: 0, xMax: 10, yLabel: "Displacement", yMin: -1, yMax: 1 },
					parameters: [
						{ id: "zeta", label: "Damping", min: 0.05, max: 0.8, step: 0.05, defaultValue: 0.25 },
						{ id: "omega", label: "Frequency", min: 1, max: 6, step: 0.5, defaultValue: 3 },
					],
					model: { expression: "exp(-zeta * x) * cos(omega * x)" },
				}),
			},
		);
		assert.equal(generated.source, "generated");
		assert.equal(generated.spec.id, "damped-osc");

		await assert.rejects(createOrResolveMicroLab(
			{ topic: "Le Chatelier pulse", generate: true },
			{ authorWithModel: async () => ({ ...BUILTIN_MICRO_LABS[0], model: { expression: "broken_func(x)" } }) },
		), /broken_func/);
		const failure = await microLabPostResponse(new Request("http://fixture/api/micro-lab", {
			method: "POST", body: JSON.stringify({ topic: "Le Chatelier pulse", generate: true }),
		}), { authorWithModel: async () => { throw Object.assign(new Error("fixture provider rejected the key"), { status: 401 }); } });
		assert.equal(failure.status, 401);
		assert.deepEqual(await failure.json(), { error: "fixture provider rejected the key" });
	});
});

describe("MicroLabCard DOM Interaction: Phase 1 → Phase 2 → Live Sliders → Phase 3", () => {
	const dom = parseHTML("<html><body></body></html>");
	const globals = globalThis as Record<string, unknown>;
	const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();
	let createRoot: typeof import("react-dom/client").createRoot;
	let root: Root | undefined;
	let host: HTMLDivElement | undefined;

	before(async () => {
		Object.assign(dom.document, { oninput: null, onchange: null });
		for (const [key, value] of Object.entries({
			window: dom.window,
			document: dom.document,
			navigator: globals.navigator ?? { userAgent: "", language: "zh-CN" },
			Node: dom.window.Node,
			Element: dom.window.Element,
			HTMLElement: dom.window.HTMLElement,
			SVGElement: dom.window.SVGElement,
			HTMLInputElement: dom.window.HTMLInputElement,
			Event: dom.window.Event,
			CustomEvent: dom.window.CustomEvent,
			IS_REACT_ACT_ENVIRONMENT: true,
		})) {
			savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
			Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
		}
		({ createRoot } = await import("react-dom/client"));
	});

	after(() => {
		for (const [key, desc] of savedDescriptors) {
			if (desc) Object.defineProperty(globalThis, key, desc);
			else delete globals[key];
		}
	});

	afterEach(async () => {
		if (root) {
			await act(async () => {
				root?.unmount();
			});
		}
		host?.remove();
		root = undefined;
		host = undefined;
	});

	function byTestId<T extends Element = HTMLElement>(id: string): T {
		const el = document.querySelector<T>(`[data-testid="${id}"]`);
		assert.ok(el, `Missing element [data-testid="${id}"]`);
		return el;
	}

	async function clickEl(el: Element) {
		await act(async () => {
			el.dispatchEvent(new dom.window.Event("click", { bubbles: true, cancelable: true }));
		});
	}

	async function setRangeInput(input: HTMLInputElement, nextValue: string) {
		const nativeValueSetter = Object.getOwnPropertyDescriptor(
			dom.window.HTMLInputElement.prototype,
			"value",
		)?.set;
		assert.ok(nativeValueSetter, "Missing HTMLInputElement.prototype.value setter");
		nativeValueSetter.call(input, nextValue);
		await act(async () => {
			input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		});
	}

	it("progresses cleanly from Phase 1 prediction through Phase 2 live counterfactual sliders to Phase 3 causal explanation", async () => {
		const completions: MicroLabCompletionPayload[] = [];
		const selectedNodes: string[] = [];

		host = document.createElement("div") as unknown as HTMLDivElement;
		document.body.appendChild(host);
		root = createRoot(host);

		await act(async () => {
			root!.render(
				createElement(
					I18nProvider,
					{
						initialLocale: "zh-CN",
						children: createElement(MicroLabCard, {
							spec: BUILTIN_MICRO_LABS[0]!,
							onComplete: (payload) => completions.push(payload),
							onSelectNode: (nodeId) => selectedNodes.push(nodeId),
						}),
					},
				),
			);
		});

		const card = byTestId("micro-lab-card");
		assert.equal(card.getAttribute("data-phase"), "predict");

		const runBtn = byTestId<HTMLButtonElement>("micro-lab-run-btn");
		assert.equal(runBtn.disabled, false, "A prediction is optional");

		// Activate 5-Point Keyboard Stepper and sculpt a prediction curve
		await clickEl(byTestId("micro-lab-keyboard-toggle"));
		assert.ok(byTestId("micro-lab-keyboard-stepper"));
		await setRangeInput(byTestId<HTMLInputElement>("micro-lab-station-0"), "0");
		await setRangeInput(byTestId<HTMLInputElement>("micro-lab-station-1"), "0");
		await setRangeInput(byTestId<HTMLInputElement>("micro-lab-station-2"), "2");
		await setRangeInput(byTestId<HTMLInputElement>("micro-lab-station-3"), "10");
		await setRangeInput(byTestId<HTMLInputElement>("micro-lab-station-4"), "20");

		assert.ok(byTestId("micro-lab-predicted-curve").getAttribute("d")?.includes("L"));
		assert.equal(runBtn.disabled, false, "Run button enables once prediction points exist");

		// Pin an inflection marker on the coordinate plane & select 75% confidence
		await clickEl(byTestId("micro-lab-pin-toggle"));
		const drawSurface = byTestId("micro-lab-draw-surface");
		await act(async () => {
			const down = new dom.window.Event("pointerdown", { bubbles: true });
			Object.assign(down, { clientX: 410, clientY: 160, pointerId: 1 });
			drawSurface.dispatchEvent(down);
		});
		assert.ok(byTestId("micro-lab-inflection-marker"));
		await clickEl(byTestId("micro-lab-confidence-75"));

		// Advance to Phase 2: Observe & Manipulate
		await clickEl(runBtn);
		assert.equal(card.getAttribute("data-phase"), "observe");
		const simCurve = byTestId("micro-lab-simulated-curve");
		const initialSimPath = simCurve.getAttribute("d");
		assert.ok(initialSimPath && initialSimPath.length > 20);
		assert.ok(byTestId("micro-lab-gap-highlight"));
		assert.ok(byTestId("micro-lab-metric-correlation").textContent?.trim().length);
		assert.equal(document.querySelector('[data-testid="micro-lab-baseline-curve"]'), null);

		// Drag alpha_gel slider -> simulated curve updates live and counterfactual baseline appears
		const gelSlider = byTestId<HTMLInputElement>("micro-lab-slider-alpha_gel");
		await setRangeInput(gelSlider, "0.34");
		const updatedSimPath = byTestId("micro-lab-simulated-curve").getAttribute("d");
		assert.notEqual(updatedSimPath, initialSimPath, "Simulated curve must update live on slider change");
		assert.ok(byTestId("micro-lab-baseline-curve"), "Counterfactual baseline curve must appear when slider moves");

		// Advance to Phase 3: Explain
		await clickEl(byTestId("micro-lab-explain-btn"));
		assert.equal(card.getAttribute("data-phase"), "explain");
		assert.ok(byTestId("micro-lab-explain-panel").textContent?.includes("Flory-Stockmayer") || byTestId("micro-lab-explain-panel").textContent?.includes("凝胶点"));
		assert.equal(completions.length, 1);
		assert.equal(completions[0]!.confidence, 75);
		assert.equal(completions[0]!.specId, "epoxy-cure-stress");
		assert.ok(completions[0]!.markedInflectionX !== null);

		// Click proposition node badge
		await clickEl(byTestId("micro-lab-node-epoxy-gel-point"));
		assert.deepEqual(selectedNodes, ["epoxy-gel-point"]);
	});

	it("runs simulation with zero prediction points and reports formulas that cannot be evaluated", async () => {
		host = document.createElement("div") as unknown as HTMLDivElement;
		document.body.appendChild(host);
		root = createRoot(host);
		const render = async (spec: MicroLabSpec) => act(async () => {
			root!.render(createElement(I18nProvider, { initialLocale: "zh-CN", children: createElement(MicroLabCard, { spec }) }));
		});
		await render(BUILTIN_MICRO_LABS[0]!);
		await clickEl(byTestId("micro-lab-run-btn"));
		assert.ok(byTestId("micro-lab-simulated-curve").getAttribute("d")?.includes("L"));
		assert.ok(byTestId("micro-lab-sliders"));
		assert.equal(host.querySelector('[data-testid="micro-lab-metric-correlation"]'), null);
		assert.equal(host.querySelector('[data-testid="micro-lab-predicted-curve"]'), null);
		const broken = { ...BUILTIN_MICRO_LABS[0]!, id: "fixture-formula", model: { expression: "sin(x" } };
		let reason = "";
		assert.throws(() => parseMathExpression("sin(x"), error => { reason = (error as Error).message; return true; });
		await render(broken);
		assert.equal(byTestId("micro-lab-formula-error").textContent?.trim(), `公式错误：model.expression: ${reason}`);
		assert.equal(host.querySelector('[data-testid="micro-lab-simulated-curve"]'), null);
		assert.throws(() => evaluateMicroLabSeries({ ...broken, model: { expression: "0 / 0" } }, {}), /model.expression: No finite sample values/);
	});

	it("shows the original custom Micro-Lab request error", async t => {
		host = document.createElement("div") as unknown as HTMLDivElement;
		document.body.appendChild(host);
		root = createRoot(host);
		t.mock.method(globalThis, "fetch", async () => Response.json({ error: "fixture generation service rejected request" }, { status: 500 }));
		await act(async () => { root!.render(createElement(I18nProvider, { initialLocale: "zh-CN", children: createElement(MicroLabWorkbench) })); });
		const generate = Array.from(host.querySelectorAll("button")).find(button => button.textContent?.trim() === "按当前知识点生成");
		assert.ok(generate);
		await clickEl(generate);
		assert.match(host.querySelector('[role="alert"]')?.textContent ?? "", /fixture generation service rejected request/);
	});

	it("supports freehand pointer strokes and English localization", async () => {
		host = document.createElement("div") as unknown as HTMLDivElement;
		document.body.appendChild(host);
		root = createRoot(host);

		await act(async () => {
			root!.render(
				createElement(
					I18nProvider,
					{
						initialLocale: "en",
						children: createElement(MicroLabCard, {
							spec: BUILTIN_MICRO_LABS[1]!,
						}),
					},
				),
			);
		});

		assert.match(byTestId("micro-lab-card").textContent ?? "", /Base-Rate Neglect/i);

		const surface = byTestId("micro-lab-draw-surface");
		await act(async () => {
			for (const [type, x, y] of [
				["pointerdown", 100, 280],
				["pointermove", 280, 210],
				["pointermove", 520, 90],
				["pointerup", 520, 90],
			] as const) {
				const ev = new dom.window.Event(type, { bubbles: true });
				Object.assign(ev, { clientX: x, clientY: y, pointerId: 7 });
				surface.dispatchEvent(ev);
			}
		});

		const runBtn = byTestId<HTMLButtonElement>("micro-lab-run-btn");
		assert.equal(runBtn.disabled, false);
		await clickEl(runBtn);
		assert.equal(byTestId("micro-lab-card").getAttribute("data-phase"), "observe");
		assert.match(byTestId("micro-lab-diagnostic").textContent ?? "", /Geometric curve check/i);
	});
});
