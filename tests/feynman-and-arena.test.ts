import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, describe, test, type TestContext } from "node:test";
import { parseHTML } from "linkedom";
import { I18nProvider, type Locale } from "../lib/i18n/index.ts";
import {
	applyArenaInterrogation,
	applyArenaVerdict,
	applyFeynmanTurn,
	buildFeynmanSubgraph,
	createArenaSession,
	createFeynmanSession,
	seedApprenticePersona,
	validateScopedVerdict,
	type FeynmanSession,
	type GraphChain,
	type GraphNode,
	type ReviewEvent,
	type ScopedEpistemicVerdict,
} from "../src/core/index.ts";
import {
	arenaResponse,
	createArenaService,
	createFeynmanService,
	feynmanResponse,
	type EpistemicLedgerRecord,
} from "../src/server/index.ts";
import { POST as feynmanRoutePost } from "../app/api/feynman/route.ts";
import { POST as arenaRoutePost } from "../app/api/arena/route.ts";
import { FeynmanStudio } from "../components/feynman-studio.tsx";
import { EpistemicArena } from "../components/epistemic-arena.tsx";
import { GraphIntelDock } from "../components/graph-intel-dock.tsx";

const NOW = "2026-11-10T12:00:00.000Z";

const arenaModel = {
	openingClash: async () => ({ advocateOpening: "The cure mechanism supports the claim.", criticOpening: "What is the role of relaxation?" }),
	interrogate: async () => ({ advocateReply: "The evidence holds after gelation.", criticReply: "Only below the relaxation temperature.", exposedTension: "Bound the temperature." }),
};
const feynmanModel = {
	async openingLine(session: FeynmanSession) {
		assert.deepEqual(session.turns, []);
		return "Custom apprentice opening: teach me why cure stress locks in!";
	},
	async evaluateStructure(session: FeynmanSession, text: string) {
		const missing = session.subgraph.nodes.some(node => node.id === "n_gel") && !/gel point|gelation modulus lock/i.test(text);
		return {
			explainedNodeIds: session.subgraph.nodes.filter(node => !missing || node.id === "n_shrink").map(node => node.id),
			skippedCoPremiseIds: missing ? ["n_gel"] : [],
			circularJump: false,
			...(missing ? { reductioHint: "What happens if the resin can still flow?" } : {}),
		};
	},
	apprenticeReply: async () => ({ reply: "I see how the premises work together.", activeDoubt: "Check the relaxation boundary." }),
};

function mockActivityApi(t: TestContext, { nodes, chains }: { nodes: GraphNode[]; chains: GraphChain[] }, failure?: (action: string) => Response | undefined) {
	const settingsStore = { readSettings: () => null };
	const graphStore = { readNodes: () => nodes.filter(node => !node.id.startsWith("arg_")), readChains: () => chains, readSources: () => [], appendNode: () => {} };
	const arena = createArenaService({ graphStore, settingsStore, recallFn: async () => [], appendEpistemicRecord: () => {}, llm: arenaModel });
	const feynman = createFeynmanService({ graphStore, settingsStore, chatStore: { listChats: () => [], getChat: () => null }, llm: feynmanModel });
	t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const route = String(input);
		const rejected = failure && failure(JSON.parse(String(init?.body)).action);
		if (rejected) return rejected;
		const req = new Request(`http://localhost${route}`, init);
		if (route === "/api/feynman") return feynmanResponse(req, feynman);
		if (route === "/api/arena") return arenaResponse(req, arena);
		throw new Error(`Unexpected fetch URL: ${route}`);
	});
}

function makeSampleGraph(): { nodes: GraphNode[]; chains: GraphChain[] } {
	const nodes: GraphNode[] = [
		{
			id: "n_shrink",
			name: "Cure chemical shrinkage",
			statement: "Crosslinking covalent bond formation reduces molar volume during resin cure.",
			aliases: ["chemical volumetric shrinkage", "cure shrinkage"],
			createdAt: NOW,
			provenance: [{ chatId: "chat_1", messageId: "m1" }],
		},
		{
			id: "n_gel",
			name: "Post-gelation modulus lock",
			statement: "Past the gel point, viscous flow ceases and elastic modulus locks network deformation.",
			aliases: ["modulus lock past gel point", "gelation network lock"],
			createdAt: NOW,
			provenance: [{ chatId: "src_paper_1", messageId: "" }],
		},
		{
			id: "n_stress",
			name: "Residual cure stress",
			statement: "Irreversible residual cure stress accumulates when chemical shrinkage occurs after gelation modulus lock.",
			aliases: ["internal residual stress"],
			createdAt: NOW,
			provenance: [{ chatId: "chat_1", messageId: "m2" }],
		},
		{
			id: "n_unrelated",
			name: "Unrelated optical index",
			statement: "Refractive index shifts slightly with density.",
			aliases: [],
			createdAt: NOW,
			provenance: [],
		},
		{
			id: "arg_joint_1",
			name: "⟹",
			statement: "derived Canvas junction",
			aliases: [],
			createdAt: NOW,
			provenance: [],
		},
	];

	const chains: GraphChain[] = [
		{
			id: "arg_joint_1",
			premises: ["n_shrink", "n_gel"],
			conclusion: "n_stress",
			provenance: [{ chatId: "chat_1", messageId: "m2" }],
			createdAt: NOW,
		},
	];
	return { nodes, chains };
}

function makeZhGraph(): { nodes: GraphNode[]; chains: GraphChain[] } {
	const nodes: GraphNode[] = [
		{
			id: "n_zh_p1",
			name: "固化体积收缩",
			statement: "交联反应形成共价键使分子间距减小，产生化学体积收缩。",
			aliases: ["化学收缩"],
			createdAt: NOW,
			provenance: [{ chatId: "chat_zh", messageId: "m1" }],
		},
		{
			id: "n_zh_p2",
			name: "凝胶点模量锁死",
			statement: "跨过凝胶点后黏性流动停止，弹性模量上升将形变锁死在网络内。",
			aliases: ["模量锁死"],
			createdAt: NOW,
			provenance: [{ chatId: "src_zh_doc", messageId: "" }],
		},
		{
			id: "n_zh_c",
			name: "残余内应力累积",
			statement: "当固化体积收缩发生在凝胶点模量锁死之后时，不可逆残余内应力显著累积。",
			aliases: ["固化残余应力"],
			createdAt: NOW,
			provenance: [{ chatId: "chat_zh", messageId: "m2" }],
		},
	];
	const chains: GraphChain[] = [
		{
			id: "arg_zh_1",
			premises: ["n_zh_p1", "n_zh_p2"],
			conclusion: "n_zh_c",
			provenance: [{ chatId: "chat_zh", messageId: "m2" }],
			createdAt: NOW,
		},
	];
	return { nodes, chains };
}

// ─── DOM Harness for React 19 + linkedom ─────────────────────────────────────

let cleanupDom: (() => Promise<void>) | undefined;
afterEach(async () => {
	await cleanupDom?.();
	cleanupDom = undefined;
});

async function mountWithLocale(element: React.ReactElement, locale: Locale = "en") {
	const { document: doc, window: win } = parseHTML("<html><body><div id='root'></div></body></html>");
	let active: Element = doc.body;
	Object.defineProperty(doc, "activeElement", { configurable: true, get: () => active });
	Object.assign(doc, { oninput: null });
	win.HTMLElement.prototype.focus = function () {
		active = this;
	};

	const previousGlobals = new Map<string, PropertyDescriptor | undefined>();
	const globalsToInstall: Record<string, unknown> = {
		window: win,
		document: doc,
		navigator: { userAgent: "Mozilla/5.0 (Node)", language: locale },
		Node: win.Node,
		Element: win.Element,
		HTMLElement: win.HTMLElement,
		HTMLInputElement: win.HTMLInputElement,
		HTMLTextAreaElement: win.HTMLTextAreaElement,
		HTMLSelectElement: win.HTMLSelectElement,
		SVGElement: win.SVGElement ?? win.Element,
		Event: win.Event,
		KeyboardEvent: win.KeyboardEvent ?? win.Event,
		IS_REACT_ACT_ENVIRONMENT: true,
	};

	for (const [name, value] of Object.entries(globalsToInstall)) {
		previousGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
	}

	const { createRoot } = await import("react-dom/client");
	const host = doc.getElementById("root")!;
	const root = createRoot(host);

	await act(async () => {
		root.render(React.createElement(I18nProvider, { initialLocale: locale, children: element }));
	});

	cleanupDom = async () => {
		await act(async () => {
			root.unmount();
		});
		for (const [name, desc] of previousGlobals) {
			if (desc) Object.defineProperty(globalThis, name, desc);
			else delete (globalThis as Record<string, unknown>)[name];
		}
	};

	return {
		doc,
		win,
		host,
		async click(el: Element | null) {
			assert.ok(el, "Expected clickable element to exist");
			await act(async () => {
				(el as HTMLElement).click();
			});
		},
		async typeInto(selector: string, text: string) {
			const el = host.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement | null;
			assert.ok(el, `Expected input matching ${selector}`);
			const proto =
				el.tagName === "TEXTAREA"
					? win.HTMLTextAreaElement.prototype
					: win.HTMLInputElement.prototype;
			const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
			if (setter) setter.call(el, text);
			else el.value = text;
			await act(async () => {
				el.dispatchEvent(new win.Event("input", { bubbles: true }));
				el.dispatchEvent(new win.Event("change", { bubbles: true }));
			});
		},
	};
}

// ─── 1. Leap #1 Core & Server Tests ──────────────────────────────────────────

describe("Leap #1 — Feynman Reversal Core & Server", () => {
	test("buildFeynmanSubgraph extracts upstream DAG, filters unrelated/arg_ nodes, and assigns bottom-up depths", () => {
		const { nodes, chains } = makeSampleGraph();
		const sub = buildFeynmanSubgraph("n_stress", nodes, chains);

		assert.equal(sub.targetNodeId, "n_stress");
		assert.deepEqual(
			sub.nodes.map((n) => n.id),
			["n_gel", "n_shrink", "n_stress"],
		);
		assert.equal(sub.chains.length, 1);
		assert.equal(sub.chains[0]!.id, "arg_joint_1");

		const shrink = sub.nodes.find((n) => n.id === "n_shrink")!;
		const stress = sub.nodes.find((n) => n.id === "n_stress")!;
		assert.equal(shrink.depth, 0);
		assert.equal(shrink.role, "premise");
		assert.equal(shrink.status, "unlit");
		assert.equal(stress.depth, 1);
		assert.equal(stress.role, "target");
	});

	test("buildFeynmanSubgraph handles multi-hop intermediates and malformed cycles without looping", () => {
		const nodes: GraphNode[] = [
			{ id: "n_a", name: "Leaf A", statement: "Premise A holds.", aliases: [], createdAt: NOW, provenance: [] },
			{ id: "n_b", name: "Mid B", statement: "Intermediate B holds.", aliases: [], createdAt: NOW, provenance: [] },
			{ id: "n_c", name: "Target C", statement: "Target conclusion C holds.", aliases: [], createdAt: NOW, provenance: [] },
		];
		const chains: GraphChain[] = [
			{ id: "arg_1", premises: ["n_a"], conclusion: "n_b", provenance: [], createdAt: NOW },
			{ id: "arg_2", premises: ["n_b"], conclusion: "n_c", provenance: [], createdAt: NOW },
			// Malformed cycle B -> A
			{ id: "arg_cycle", premises: ["n_b"], conclusion: "n_a", provenance: [], createdAt: NOW },
		];
		const sub = buildFeynmanSubgraph("n_c", nodes, chains);
		assert.equal(sub.nodes.length, 3);
		assert.equal(sub.nodes.find((n) => n.id === "n_c")!.role, "target");
		assert.equal(sub.nodes.find((n) => n.id === "n_b")!.role, "intermediate");
	});

	test("circular jump (asserting conclusion with zero upstream support) withholds target illumination and raises reductio fissure", () => {
		const { nodes, chains } = makeSampleGraph();
		const s0 = createFeynmanSession({
			id: "feyn_circ",
			targetNodeId: "n_stress",
			nodes,
			chains,
			locale: "en",
			now: NOW,
		});
		const evaluation = {
			explainedNodeIds: ["n_stress"],
			circularJump: true,
			apprenticeReply: "What prerequisite makes stress accumulate?",
			activeDoubt: "Missing upstream support.",
		};
		const s1 = applyFeynmanTurn(s0, evaluation, { text: "Residual cure stress accumulates.", now: NOW });
		assert.equal(s1.mastered, false);
		assert.equal(s1.subgraph.nodes.find((n) => n.id === "n_stress")!.status, "unlit");
		assert.ok(s1.subgraph.nodes.some((n) => n.status === "fissure"));
	});

	test("seedApprenticePersona prioritizes past overconfident ReviewEvents and includes dropped co-premise flaws", () => {
		const { nodes, chains } = makeSampleGraph();
		const sub = buildFeynmanSubgraph("n_stress", nodes, chains);
		const reviewEvents: ReviewEvent[] = [
			{
				nodeId: "n_shrink",
				at: Date.parse(NOW),
				grade: 1,
				correct: false,
				confidence: 85,
				missClass: "structural",
				chatId: "chat_1",
				concludeCallId: "call_1",
			},
		];

		const persona = seedApprenticePersona(sub, { reviewEvents, locale: "en" });
		assert.equal(persona.misconceptions.length, 2);
		assert.equal(persona.misconceptions[0]!.kind, "past_overconfident_miss");
		assert.equal(persona.misconceptions[0]!.anchorNodeId, "n_shrink");
		assert.equal(persona.misconceptions[1]!.kind, "dropped_copremise");
		assert.equal(persona.misconceptions[1]!.anchorNodeId, "n_gel");
	});

	test("co-premise omission triggers Socratic reductio fissure; supplying the missing premise achieves mastery", () => {
		const { nodes, chains } = makeSampleGraph();
		const s0 = createFeynmanSession({
			id: "feyn_1",
			targetNodeId: "n_stress",
			nodes,
			chains,
			locale: "en",
			now: NOW,
		});
		assert.equal(s0.mastered, false);

		// Turn 1: Learner explains shrinkage and jumps to residual cure stress, skipping gelation modulus lock!
		const eval1 = {
			explainedNodeIds: ["n_shrink", "n_stress"],
			skippedCoPremiseIds: ["n_gel"],
			reductioQuestion: "What happens if the resin can still flow after gelation?",
			apprenticeReply: "Could the specimen relax its stress in that case?",
			activeDoubt: "I do not yet understand modulus lock.",
		};

		const s1 = applyFeynmanTurn(s0, eval1, {
			text: "Crosslinking causes cure chemical shrinkage, so residual stress accumulates.",
			now: NOW,
		});
		assert.equal(s1.mastered, false);
		assert.equal(s1.subgraph.nodes.find((n) => n.id === "n_shrink")!.status, "illuminated");
		assert.equal(s1.subgraph.nodes.find((n) => n.id === "n_gel")!.status, "fissure");
		assert.equal(s1.subgraph.nodes.find((n) => n.id === "n_stress")!.status, "unlit");
		assert.equal(s1.subgraph.chains[0]!.hasFissure, true);
		assert.equal(s1.fissures.length, 1);
		assert.equal(s1.fissures[0]!.resolved, false);

		// Turn 2: Learner explains post-gelation modulus lock and reconnects the conclusion!
		const eval2 = {
			explainedNodeIds: ["n_gel", "n_stress"],
			apprenticeReply: "The modulus lock explains why the shrinkage strain remains.",
			activeDoubt: "",
		};
		const s2 = applyFeynmanTurn(s1, eval2, {
			text: "Past the gel point viscous flow ceases and modulus lock traps shrinkage as residual cure stress.",
			now: NOW,
		});
		assert.equal(s2.mastered, true);
		assert.ok(s2.subgraph.nodes.every((n) => n.status === "illuminated"));
		assert.equal(s2.subgraph.chains[0]!.illuminated, true);
		assert.ok(s2.fissures.every((f) => f.resolved));
	});

	test("POST /api/feynman returns model failures and retries the same saved session", async () => {
		const { nodes, chains } = makeSampleGraph();
		let modelOffline = true;
		const service = createFeynmanService({
			graphStore: {
				readNodes: () => nodes.filter((n) => !n.id.startsWith("arg_")),
				readChains: () => chains,
			},
			chatStore: { listChats: () => [], getChat: () => null },
			settingsStore: { readSettings: () => null },
			llm: { ...feynmanModel, async apprenticeReply() {
				if (modelOffline) throw new Error("connect ECONNREFUSED 127.0.0.1");
				return feynmanModel.apprenticeReply();
			} },
			now: () => NOW,
		});

		const startRes = await feynmanResponse(
			new Request("http://localhost/api/feynman", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "start", targetNodeId: "n_stress" }),
			}),
			service,
		);
		assert.equal(startRes.status, 200);
		const started = (await startRes.json()) as { session: FeynmanSession };
		assert.deepEqual(started.session.turns, [{
			id: `${started.session.id}_t0`, speaker: "apprentice",
			text: "Custom apprentice opening: teach me why cure stress locks in!", timestamp: NOW,
		}]);

		const teach = () => feynmanResponse(new Request("http://localhost/api/feynman", {
			method: "POST", body: JSON.stringify({
				action: "teach", sessionId: started.session.id,
				explanation: "Cure chemical shrinkage reduces molar volume, therefore residual cure stress accumulates!",
			}),
		}), service);
		const failed = await teach();
		assert.equal(failed.status, 500);
		assert.deepEqual(await failed.json(), { error: "connect ECONNREFUSED 127.0.0.1" });
		modelOffline = false;
		const teachRes = await teach();
		assert.equal(teachRes.status, 200);
		const taught = (await teachRes.json()) as { session: FeynmanSession };
		assert.equal(taught.session.turnCount, 1);
		assert.equal(taught.session.subgraph.nodes.find((n) => n.id === "n_gel")!.status, "fissure");

		// The default route reports a missing model for free-topic opening.
		const routeRes = await feynmanRoutePost(
			new Request("http://localhost/api/feynman", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "start", topic: "Le Chatelier Equilibrium", locale: "en" }),
			}),
		);
		assert.equal(routeRes.status, 503);
		assert.match((await routeRes.json()).error, /requires a configured cheap model/);
		const freeTopic = await service.start({ action: "start", topic: "Le Chatelier Equilibrium", nodes: [] });
		assert.equal(freeTopic.session.subgraph.nodes.length, 1);
		assert.equal(freeTopic.session.subgraph.chains.length, 0);
		assert.equal(freeTopic.session.topicTitle, "Le Chatelier Equilibrium");
	});
});

// ─── 2. Leap #2 Core & Server Tests ──────────────────────────────────────────

describe("Leap #2 — Adversarial Socratic Epistemic Arena Core & Server", () => {
	test("createArenaSession flags [unverified source], progresses cross-examination rounds, and validates scoped verdicts", () => {
		const { nodes, chains } = makeSampleGraph();
		const s0 = createArenaSession({
			id: "arena_1",
			targetNodeId: "n_gel",
			pairedNodeId: "n_shrink",
			nodes,
			chains,
			advocateOpening: "Cure stress follows the proposed mechanism.",
			criticOpening: "The valid temperature range is still open.",
			locale: "en",
			now: NOW,
		});

		assert.equal(s0.isUnverifiedSource, true, "src_paper_1 provenance marks session as unverified source");
		assert.equal(s0.round, 1);
		assert.equal(s0.turns.length, 2);

		const s1 = applyArenaInterrogation(s0, {
			question: "What happens above the glass transition temperature?",
			target: "both",
			citedEvidenceIds: [s0.evidence[0]!.id],
			advocateReply: "The mechanism holds below Tg.",
			criticReply: "Above Tg the mechanism may change.",
			exposedTension: "Bound the operating temperature.",
			now: NOW,
		});
		assert.equal(s1.round, 2);
		assert.equal(s1.turns.length, 5);

		const draft = validateScopedVerdict({ verdict: "conditional", refinedStatement: "", scopeConditions: [], rejectedFallacies: [] });
		assert.deepEqual(draft, { ok: true, value: { verdict: "conditional", refinedStatement: "", scopeConditions: [], rejectedFallacies: [] } });

		// Valid conditional verdict succeeds
		const valid = validateScopedVerdict({
			verdict: "conditional",
			refinedStatement: "Elastic modulus locks cure shrinkage strain once conversion exceeds the gel point.",
			scopeConditions: ["Conversion alpha > alpha_gel", "Temperature below stress-relaxation regime"],
			rejectedFallacies: ["Assuming viscous relaxation persists post-gelation"],
			targetNodeId: "n_gel",
		});
		assert.equal(valid.ok, true);
		if (valid.ok) {
			const s2 = applyArenaVerdict(s1, valid.value, { committedNodeId: "n_gel", now: NOW });
			assert.equal(s2.status, "adjudicated");
			assert.equal(s2.verdict?.scopeConditions.length, 2);
		}
	});

	test("POST /api/arena service commits scoped verdict to GraphStore and epistemic ledger", async () => {
		const { nodes, chains } = makeSampleGraph();
		const appendedNodes: GraphNode[] = [];
		const epistemicRecords: EpistemicLedgerRecord[] = [];
		let rateLimited = true;

		const service = createArenaService({
			graphStore: {
				readNodes: () => [...nodes.filter((n) => !n.id.startsWith("arg_")), ...appendedNodes],
				readChains: () => chains,
				readSources: () => [{ id: "src_paper_1", filePath: "notes/cure-paper.pdf", importedAt: NOW }],
				appendNode: (node) => appendedNodes.push(node),
			},
			settingsStore: { readSettings: () => null },
			recallFn: async () => [
				{
					id: "src_paper_1:0",
					kind: "source",
					title: "cure-paper.pdf",
					snippet: "Modulus rises sharply at gelation.",
					score: 4.2,
					reasons: [{ code: "match", detail: "term match" }],
					location: { filePath: "notes/cure-paper.pdf", page: 1 },
				},
			],
			appendEpistemicRecord: (rec) => epistemicRecords.push(rec),
			llm: { ...arenaModel, async interrogate() {
				if (rateLimited) throw Object.assign(new Error("429 rate limit"), { status: 429 });
				return arenaModel.interrogate();
			} },
			now: () => NOW,
		});

		const startRes = await arenaResponse(
			new Request("http://localhost/api/arena", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "start", nodeId: "n_gel", sourceId: "src_paper_1" }),
			}),
			service,
		);
		assert.equal(startRes.status, 200);
		const { session } = (await startRes.json()) as { session: { id: string; evidence: Array<{ unverified: boolean }> } };
		assert.ok(session.evidence.some((e) => e.unverified));
		const ask = () => arenaResponse(new Request("http://localhost/api/arena", {
			method: "POST", body: JSON.stringify({ action: "interrogate", sessionId: session.id, question: "What if the resin can still flow?" }),
		}), service);
		const failed = await ask();
		assert.equal(failed.status, 429);
		assert.deepEqual(await failed.json(), { error: "429 rate limit" });
		rateLimited = false;
		assert.equal((await (await ask()).json()).session.round, 2);

		const verdictRes = await arenaResponse(
			new Request("http://localhost/api/arena", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "verdict",
					sessionId: session.id,
					verdict: {
						verdict: "conditional",
						refinedStatement: "Modulus lock retains shrinkage strain past gelation.",
						scopeConditions: ["Only when cure rate exceeds relaxation rate"],
						rejectedFallacies: ["Ignoring viscoelastic relaxation at high temperature"],
					},
				}),
			}),
			service,
		);
		assert.equal(verdictRes.status, 200);
		assert.equal(appendedNodes.length, 1);
		assert.equal(appendedNodes[0]!.id, "n_gel");
		assert.match(appendedNodes[0]!.statement, /Scope: Only when cure rate exceeds relaxation rate/);
		assert.equal(epistemicRecords.length, 1);
		assert.equal(epistemicRecords[0]!.verdict, "conditional");

		// Route handler smoke test
		const routeRes = await arenaRoutePost(
			new Request("http://localhost/api/arena", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "start", claim: "Linear heating always lowers cure stress", locale: "en" }),
			}),
		);
		assert.equal(routeRes.status, 503);
		assert.match((await routeRes.json()).error, /requires a configured cheap model/);

		// Refuted verdict records epistemic rejection without appending false proposition to GraphStore
		const prevNodeCount = appendedNodes.length;
		const refutedFail = validateScopedVerdict({
			verdict: "refuted",
			refinedStatement: "False universal claim.",
			scopeConditions: [],
			rejectedFallacies: [],
		});
		assert.equal(refutedFail.ok, true);

		const refutedRes = await arenaResponse(
			new Request("http://localhost/api/arena", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "verdict",
					sessionId: session.id,
					verdict: {
						verdict: "refuted",
						refinedStatement: "Refuted: modulus does not lock below gelation conversion.",
						scopeConditions: [],
						rejectedFallacies: ["Conflating pre-gel viscosity rise with elastic network lock"],
					},
				}),
			}),
			service,
		);
		assert.equal(refutedRes.status, 200);
		assert.equal(appendedNodes.length, prevNodeCount, "refuted claim is not appended as true GraphNode");
		assert.equal(epistemicRecords[epistemicRecords.length - 1]!.verdict, "refuted");
	});
});

test("serialized older Arena and Feynman sessions can continue through their API routes", async () => {
	const { nodes, chains } = makeSampleGraph();
	const graphStore = { readNodes: () => nodes, readChains: () => chains, readSources: () => [], appendNode: () => {} };
	const settingsStore = { readSettings: () => null };
	const arena = createArenaService({ graphStore, settingsStore, llm: arenaModel });
	const feynman = createFeynmanService({ graphStore, settingsStore, llm: feynmanModel, chatStore: { listChats: () => [], getChat: () => null } });
	const oldArena = createArenaSession({ id: "arena_legacy", nodes, chains, targetNodeId: "n_gel", now: NOW,
		advocateOpening: "Historical advocate opening", criticOpening: "Historical critic opening" });
	const oldFeynman = createFeynmanSession({ id: "feynman_legacy", nodes, chains, targetNodeId: "n_stress", now: NOW, openingLine: "Historical apprentice opening" });
	const arenaRun = await arenaResponse(new Request("http://localhost/api/arena", {
		method: "POST", body: JSON.stringify({ action: "interrogate", session: oldArena, question: "Which condition was assumed?" }),
	}), arena);
	assert.equal(arenaRun.status, 200);
	assert.deepEqual((await arenaRun.json()).session.turns.slice(0, oldArena.turns.length), oldArena.turns);
	const feynmanRun = await feynmanResponse(new Request("http://localhost/api/feynman", {
		method: "POST", body: JSON.stringify({ action: "teach", session: oldFeynman, explanation: "The gel point locks the modulus." }),
	}), feynman);
	assert.equal(feynmanRun.status, 200);
	assert.deepEqual((await feynmanRun.json()).session.turns.slice(0, oldFeynman.turns.length), oldFeynman.turns);
});

// ─── 3. React Component Tests (Both `en` and `zh-CN`) ────────────────────────

describe("React Components — FeynmanStudio & EpistemicArena (en & zh-CN)", () => {
	test("FeynmanStudio renders SVG hypergraph in English, pulses fissure on co-premise skip, and fires onMastered", async t => {
		const { nodes, chains } = makeSampleGraph();
		let disconnected = true;
		mockActivityApi(t, { nodes, chains }, action => {
			if (action === "teach" && disconnected) throw new TypeError("connect ECONNREFUSED 127.0.0.1");
			return undefined;
		});
		const masteredSessions: FeynmanSession[] = [];

		const dom = await mountWithLocale(
			React.createElement(FeynmanStudio, {
				initialTargetId: "n_stress",
				nodes,
				chains,
				onMastered: (s) => masteredSessions.push(s),
			}),
			"en",
		);

		assert.match(dom.host.textContent!, /Explain It Yourself/);
		assert.match(dom.host.textContent!, /0 \/ 3 covered/);
		assert.ok(dom.host.querySelector('[data-testid="feynman-svg-map"]'));
		assert.ok(dom.host.querySelector('[data-testid="feynman-junction-arg_joint_1"]'));

		// Click mic in linkedom (no mediaDevices) -> graceful fallback to typing
		await dom.click(dom.host.querySelector('[data-testid="feynman-mic-button"]'));
		assert.ok(dom.host.querySelector('[data-testid="feynman-mic-fallback"]'));

		// Step 1: Submit partial explanation omitting gelation modulus lock -> triggers fissure
		await dom.typeInto(
			'[data-testid="feynman-input"]',
			"Crosslinking bond formation causes cure chemical shrinkage, so residual cure stress accumulates.",
		);
		await dom.click(dom.host.querySelector('[data-testid="feynman-submit"]'));
		assert.match(dom.host.querySelector('[role="alert"]')!.textContent!, /connect ECONNREFUSED/);
		assert.match(dom.host.textContent!, /0 \/ 3 covered/);
		assert.match(dom.host.querySelector<HTMLTextAreaElement>('[data-testid="feynman-input"]')!.value, /Crosslinking bond formation/);
		disconnected = false;
		await dom.click(dom.host.querySelector('[data-testid="feynman-submit"]'));

		const gelNode = dom.host.querySelector('[data-testid="feynman-map-node-n_gel"]');
		assert.equal(gelNode?.getAttribute("data-status"), "fissure");
		assert.ok(dom.host.querySelector('[data-testid="feynman-reductio-badge"]'));
		assert.ok(dom.host.querySelector('[data-testid="feynman-fissure-callout"]'));
		assert.equal(masteredSessions.length, 0);

		// Step 2: Explain missing co-premise -> full structural mastery!
		await dom.typeInto(
			'[data-testid="feynman-input"]',
			"Past the gel point viscous flow stops and post-gelation modulus lock traps network deformation, producing residual cure stress.",
		);
		await dom.click(dom.host.querySelector('[data-testid="feynman-submit"]'));

		assert.match(dom.host.textContent!, /3 \/ 3 covered/);
		assert.ok(dom.host.querySelector('[data-testid="feynman-mastered-banner"]'));
		assert.equal(masteredSessions.length, 1);
	});

	test("FeynmanStudio renders full Simplified Chinese (zh-CN) UI and illuminates prerequisites", async t => {
		const { nodes, chains } = makeZhGraph();
		mockActivityApi(t, { nodes, chains });
		const dom = await mountWithLocale(
			React.createElement(FeynmanStudio, {
				initialTargetId: "n_zh_c",
				nodes,
				chains,
			}),
			"zh-CN",
		);

		assert.match(dom.host.textContent!, /自己讲一遍 · 查漏补缺/);
		assert.match(dom.host.textContent!, /推导脉络/);
		assert.match(dom.host.textContent!, /0 \/ 3 已讲到/);

		await dom.typeInto(
			'[data-testid="feynman-input"]',
			"交联反应产生固化体积收缩，并且跨过凝胶点后黏性流动停止、凝胶点模量锁死，两者共同导致残余内应力累积。",
		);
		await dom.click(dom.host.querySelector('[data-testid="feynman-submit"]'));

		assert.match(dom.host.textContent!, /3 \/ 3 已讲到/);
		assert.ok(dom.host.querySelector('[data-testid="feynman-mastered-banner"]'));
	});

	test("EpistemicArena preserves the round and draft on an HTTP 429 and accepts a conditional verdict with blanks", async t => {
		const { nodes, chains } = makeSampleGraph();
		let rateLimited = true;
		mockActivityApi(t, { nodes, chains }, action => action === "interrogate" && rateLimited ? Response.json({ error: "429 rate limit" }, { status: 429 }) : undefined);
		const committed: ScopedEpistemicVerdict[] = [];

		const dom = await mountWithLocale(
			React.createElement(EpistemicArena, {
				initialNodeId: "n_gel",
				initialSourceId: "src_paper_1",
				nodes,
				chains,
				onVerdictCommitted: ({ verdict }) => committed.push(verdict),
			}),
			"en",
		);

		assert.match(dom.host.textContent!, /Weigh Both Sides/);
		assert.ok(dom.host.querySelector('[data-testid="arena-unverified-badge"]'));
		assert.match(dom.host.textContent!, /Round 1/);

		// Cite first evidence slice and cross-examine Critic
		const firstCiteBtn = dom.host.querySelector<HTMLButtonElement>('[data-testid^="arena-cite-"]');
		await dom.click(firstCiteBtn);
		assert.equal(firstCiteBtn?.getAttribute("aria-pressed"), "true");

		await dom.click(dom.host.querySelector('[data-testid="arena-target-critic"]'));
		await dom.typeInto('[data-testid="arena-question-input"]', "What relaxation time invalidates the lock assumption?");
		await dom.click(dom.host.querySelector('[data-testid="arena-interrogate-submit"]'));

		assert.match(dom.host.querySelector('[role="alert"]')!.textContent!, /429 rate limit/);
		assert.match(dom.host.textContent!, /Round 1/);
		assert.match(dom.host.querySelector<HTMLTextAreaElement>('[data-testid="arena-question-input"]')!.value, /relaxation time/);
		rateLimited = false;
		await dom.click(dom.host.querySelector('[data-testid="arena-interrogate-submit"]'));
		assert.match(dom.host.textContent!, /Round 2/);
		await dom.typeInto('[data-testid="arena-refined-statement"]', "");
		await dom.click(dom.host.querySelector('[data-testid="arena-commit-verdict"]'));
		assert.equal(committed.length, 1);
		assert.equal(committed[0]!.verdict, "conditional");
		assert.deepEqual(committed[0]!.scopeConditions, []);
		assert.match(dom.host.querySelector('[data-testid="arena-verdict-committed"]')!.textContent!, /Untitled proposition/);
	});

	test("EpistemicArena renders Simplified Chinese (zh-CN) UI, quick-adds conflict scope conditions, and degrades mic cleanly", async t => {
		const { nodes, chains } = makeZhGraph();
		mockActivityApi(t, { nodes, chains });
		const committed: ScopedEpistemicVerdict[] = [];

		const dom = await mountWithLocale(
			React.createElement(EpistemicArena, {
				initialNodeId: "n_zh_p2",
				initialSourceId: "src_zh_doc",
				nodes,
				chains,
				onVerdictCommitted: ({ verdict }) => committed.push(verdict),
			}),
			"zh-CN",
		);

		assert.match(dom.host.textContent!, /正反辨析 · 理清成立条件/);
		assert.match(dom.host.textContent!, /支持方 · 为什么成立/);
		assert.match(dom.host.textContent!, /质疑方 · 反例与局限/);
		assert.match(dom.host.textContent!, /整理最终结论与成立条件/);

		// Mic unavailable graceful fallback in zh-CN
		await dom.click(dom.host.querySelector('[data-testid="arena-mic-button"]'));
		assert.ok(dom.host.querySelector('[data-testid="arena-mic-fallback"]'));

		// Quick-insert surfaced boundary condition from Critic's conflicts
		const quickScopeBtn = dom.host.querySelector('[data-testid^="arena-quick-scope-"]');
		await dom.click(quickScopeBtn);
		assert.ok(dom.host.querySelector('[data-testid="arena-scope-list"]'));

		await dom.click(dom.host.querySelector('[data-testid="arena-commit-verdict"]'));
		assert.equal(committed.length, 1);
		assert.ok(committed[0]!.scopeConditions.length >= 1);
	});

	test("a failed model synthesis reports the original error without replacing the last graph result", async t => {
		const { nodes, chains } = makeSampleGraph();
		t.mock.method(globalThis, "fetch", async () => Response.json({ error: "429 rate limit" }, { status: 429 }));
		const dom = await mountWithLocale(React.createElement(GraphIntelDock, {
			openTab: "whatif", onTabChange: () => {}, propositions: nodes, chains,
			selectedNodeId: "n_gel", onHighlightNodes: () => {}, onEpistemicUpdated: () => {},
		}), "en");
		await dom.click(dom.host.querySelector('[data-testid="whatif-run-btn"]'));
		const result = dom.host.querySelector('[data-testid="whatif-results"]')!;
		const previous = result.textContent;
		const deep = [...dom.host.querySelectorAll("button")].find(button => button.textContent?.includes("Explore deeper effects"));
		await dom.click(deep ?? null);
		assert.equal(dom.host.querySelector('[role="alert"]')?.textContent, "429 rate limit");
		assert.equal(result.textContent, previous);
	});

	test("Components drive HTTP /api/feynman and /api/arena routes end-to-end when fetch is wired", async () => {
		const { nodes, chains } = makeSampleGraph();
		const feynmanSvc = createFeynmanService({
			graphStore: { readNodes: () => nodes.filter((n) => !n.id.startsWith("arg_")), readChains: () => chains },
			chatStore: { listChats: () => [], getChat: () => null },
			settingsStore: { readSettings: () => null },
			llm: feynmanModel,
			now: () => NOW,
		});
		const arenaSvc = createArenaService({
			graphStore: {
				readNodes: () => nodes.filter((n) => !n.id.startsWith("arg_")),
				readChains: () => chains,
				readSources: () => [],
				appendNode: () => {},
			},
			settingsStore: { readSettings: () => null },
			recallFn: async () => [],
			appendEpistemicRecord: () => {},
			llm: arenaModel,
			now: () => NOW,
		});

		const originalFetch = globalThis.fetch;
		const ttsCalls: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
			if (url.endsWith("/api/feynman")) {
				return feynmanResponse(new Request("http://localhost/api/feynman", init), feynmanSvc);
			}
			if (url.endsWith("/api/arena")) {
				return arenaResponse(new Request("http://localhost/api/arena", init), arenaSvc);
			}
			if (url.endsWith("/api/speech/tts")) {
				ttsCalls.push(String(init?.body ?? ""));
				return new Response(new Uint8Array([82, 73, 70, 70]), { status: 200, headers: { "Content-Type": "audio/wav" } });
			}
			throw new Error(`Unexpected fetch URL: ${url}`);
		}) as typeof fetch;

		try {
			const dom = await mountWithLocale(
				React.createElement(
					"div",
					null,
					React.createElement(FeynmanStudio, { initialTargetId: "n_stress" }),
					React.createElement(EpistemicArena, { initialNodeId: "n_stress" }),
				),
				"en",
			);

			// Wait for initial async /api/feynman and /api/arena `start` effects
			await act(async () => {
				await new Promise((r) => setTimeout(r, 20));
			});

			assert.match(dom.host.textContent!, /Residual cure stress/);
			await dom.click(dom.host.querySelector('[data-testid="arena-play-clash"]'));
			await act(async () => {
				await new Promise((r) => setTimeout(r, 10));
			});
			assert.equal(ttsCalls.length, 2, "Play Clash dispatches dual TTS requests for Advocate and Critic");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});
