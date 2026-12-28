import React, { act, createElement } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { afterEach, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import ReadPage from "../app/read/page.tsx";
import { AudioWalkView } from "../components/audio-walk-view.tsx";
import { PracticeWindow, mathSafeProblemSummary } from "../components/practice-window.tsx";
import { ServerEventsProvider } from "../components/server-events.tsx";
import { I18nProvider, type Locale } from "../lib/i18n/index.ts";
import { formatMathForSpeech, type WalkEpisode } from "../src/core/audio-walk.ts";
import type { ChatRecord, ChatSummary, GraphChain, GraphNode } from "../src/core/contracts.ts";
import { localizeGraphNodes, nodeSourceHash, type GraphNodeTranslation } from "../src/core/graph-translations.ts";
import type { LhViewMessage, LibraryRoot } from "../src/core/index.ts";
import {
	formatSourceChapterMark,
	formatSourceChapterName,
	formatSourceDisplayTitle,
	isTruncatedEnglishSentenceHeading,
	sourceReaderHref,
	sourceStudyHref,
} from "../src/core/source-study.ts";
import { createAudioWalkService } from "../src/server/audio-walk.ts";
import type { GraphSourceStudy } from "../src/server/source-study.ts";

registerHooks({
	load(url, context, nextLoad) {
		if (url.endsWith(".css")) {
			return {
				format: "module",
				shortCircuit: true,
				source: "export default new Proxy({}, { get: (_t, key) => String(key) });",
			};
		}
		return nextLoad(url, context);
	},
});

let cleanupDom: (() => Promise<void>) | undefined;
afterEach(async () => {
	await cleanupDom?.();
	cleanupDom = undefined;
});

async function mountDom(element: React.ReactElement, locale: Locale, customFetch: typeof fetch) {
	const { document: doc, window: win } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
	let active: Element = doc.body;
	Object.defineProperty(doc, "activeElement", { configurable: true, get: () => active });
	win.HTMLElement.prototype.focus = function () { active = this; };
	win.HTMLElement.prototype.scrollTo = () => {};

	const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
	const overrides: Record<string, unknown> = {
		window: win,
		self: win,
		document: doc,
		Node: win.Node,
		Element: win.Element,
		HTMLElement: win.HTMLElement,
		HTMLInputElement: win.HTMLInputElement,
		HTMLTextAreaElement: win.HTMLTextAreaElement,
		HTMLSelectElement: win.HTMLSelectElement,
		Event: win.Event,
		CustomEvent: win.CustomEvent,
		KeyboardEvent: win.KeyboardEvent,
		MouseEvent: win.MouseEvent,
		navigator: { userAgent: "Mozilla/5.0 (NodeTest)", language: locale, mediaDevices: undefined },
		fetch: customFetch,
		IS_REACT_ACT_ENVIRONMENT: true,
		requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
		cancelAnimationFrame: (id: number) => clearTimeout(id),
	};
	for (const [k, v] of Object.entries(overrides)) {
		savedGlobals.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
		Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
	}
	Object.assign(win, {
		fetch: customFetch,
		matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
		localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
	});

	const { createRoot } = await import("react-dom/client");
	const container = doc.getElementById("root")!;
	const root = createRoot(container);

	await act(async () => {
		root.render(createElement(I18nProvider, { initialLocale: locale, children: element }));
	});

	cleanupDom = async () => {
		await act(async () => { root.unmount(); });
		for (const [k, desc] of savedGlobals.entries()) {
			if (desc) Object.defineProperty(globalThis, k, desc);
			else delete (globalThis as Record<string, unknown>)[k];
		}
	};

	return { doc, win, container };
}

// ─── 1. PracticeWindow problem summary math rendering ────────────────────────

describe("PracticeWindow math-safe problem summary & KaTeX rendering", () => {
	it("preserves LaTeX math spans and renders Eyring equation formulas via KaTeX without leaking raw TeX", () => {
		const statement =
			"在 $110\\ ^\\circ\\text{C}$ 下，底物 $\\text{A}$ 经过渡态 $\\text{TS}^\\ddagger$ 反应，满足 $\\Delta G^\\ddagger \\gg RT$ 且透射系数 $\\kappa \\approx 1$。";
		const summary = mathSafeProblemSummary(statement, 160);
		assert.match(summary, /\$110/);
		assert.match(summary, /\\Delta G\^\\ddagger \\gg RT/);
		assert.match(summary, /\\kappa \\approx 1/);

		const messages: LhViewMessage[] = [
			{
				id: "m_pose",
				role: "assistant",
				parts: [
					{
						type: "tool-problem",
						toolCallId: "call_eyring_5",
						state: "input-available",
						input: { mode: "recall", statement },
					} as never,
				],
			},
		];

		const html = renderToStaticMarkup(
			createElement(I18nProvider, {
				initialLocale: "zh-CN",
				children: createElement(PracticeWindow, { messages }),
			}),
		);
		const { document } = parseHTML(html);
		const summaryEl = document.querySelector('[data-testid="practice-problem-summary"]')!;
		assert.ok(summaryEl, "Expected practice-problem-summary element");
		const katexNodes = summaryEl.querySelectorAll(".katex");
		assert.ok(katexNodes.length >= 4, `Expected KaTeX math spans in summary, got ${katexNodes.length}`);
		assert.equal(summaryEl.querySelectorAll(".katex-error").length, 0);

		// Visible text (excluding hidden KaTeX MathML annotations) must never leak raw LaTeX commands.
		const clone = summaryEl.cloneNode(true) as Element;
		for (const ann of clone.querySelectorAll("annotation")) ann.remove();
		const visible = clone.textContent ?? "";
		assert.doesNotMatch(visible, /\\text\{|\\Delta|\\ddagger|\\kappa|\\circ|\\gg/);
	});

	it("truncates long statements cleanly without slicing inside a $...$ math span", () => {
		const longStmt =
			"这是很长的反应动力学背景说明文字用于测试截断边界行为，确保不会在公式内部把美元符号切开 " +
			"$\\Delta G^\\ddagger = -RT \\ln\\left(\\frac{kh}{\\kappa k_B T}\\right)$ 后面还有更多解释文字。";
		const truncated = mathSafeProblemSummary(longStmt, 52);
		const dollarCount = (truncated.match(/\$/g) ?? []).length;
		assert.equal(dollarCount % 2, 0, `Math delimiters must remain balanced after truncation: ${truncated}`);
		assert.ok(truncated.endsWith("…"));
	});
});

// ─── 2. formatMathForSpeech & AudioWalk / SourceStudy math rendering ─────────

describe("formatMathForSpeech (TTS spoken normalization)", () => {
	it("converts VTNA, free energy, temperature, and LaTeX symbols into natural Chinese speech without raw brackets/scripts", () => {
		const zh1 = formatMathForSpeech("在 VTNA 中用 t[cat]_T^n 作横轴，[cat]_T^n 反映催化剂级数。", "zh-CN");
		assert.match(zh1, /时间乘以总催化剂浓度的 n 次方/);
		assert.match(zh1, /总催化剂浓度的 n 次方/);
		assert.doesNotMatch(zh1, /[\[\]_^$\\]/);

		const zh2 = formatMathForSpeech("当温度为 $110\\ ^\\circ\\text{C}$ 且 $\\Delta G^\\ddagger \\gg RT$ 时，透射系数 $\\kappa$ 与 ΔG‡ 相关。", "zh-CN");
		assert.match(zh2, /110 摄氏度/);
		assert.match(zh2, /德尔塔 G 活化能/);
		assert.match(zh2, /远大于/);
		assert.match(zh2, /卡帕/);
		assert.doesNotMatch(zh2, /[\[\]_^$\\]|\\text/);

		const zh3 = formatMathForSpeech("观测速率常数 k_obs 满足 x^2 缩放，初始浓度为 [A]_0。", "zh-CN");
		assert.match(zh3, /k 下标 obs/);
		assert.match(zh3, /x 的平方/);
		assert.match(zh3, /A 的初始浓度/);
		assert.doesNotMatch(zh3, /[\[\]_^$\\]/);
	});

	it("converts scientific formulas into natural English speech", () => {
		const en1 = formatMathForSpeech("Plotting against t[cat]_T^n tests whether [cat]_T^n collapses curves at 110 °C with ΔG‡.", "en");
		assert.match(en1, /t times total catalyst concentration to the power of n/);
		assert.match(en1, /total catalyst concentration to the power of n/);
		assert.match(en1, /110 degrees Celsius/);
		assert.match(en1, /delta G double dagger/);
		assert.doesNotMatch(en1, /[\[\]_^$\\]/);
	});
});

describe("AudioWalkView & SourceStudyPage bare-formula KaTeX rendering", () => {
	it("renders t[cat]_T^n and [cat]_T^n via KaTeX in AudioWalkView and sends spoken-normalized text to TTS", async () => {
		const ttsPayloads: string[] = [];
		const episode: WalkEpisode = {
			id: "walk_math_1",
			title: "漫步电台 · VTNA 催化剂级数 [cat]_T^n",
			locale: "zh-CN",
			speechLang: "zh",
			createdAt: "2026-12-26T10:00:00.000Z",
			generatedBy: "deterministic",
			dueChainCount: 1,
			unverifiedSourceCount: 0,
			hosts: [
				{ id: "hostA", gender: "f", label: { "zh-CN": "讲解人", en: "Explainer" }, shortName: { "zh-CN": "讲解人", en: "Explainer" } },
				{ id: "hostB", gender: "m", label: { "zh-CN": "提问搭档", en: "Questioner" }, shortName: { "zh-CN": "提问搭档", en: "Questioner" } },
			],
			segments: [
				{
					id: "seg_1",
					kind: "dialogue",
					speaker: "hostA",
					stopId: "stop_1",
					lang: "zh",
					text: "在恒定活性催化剂条件下，将时间轴替换为 t[cat]_T^n 可直接检验 [cat]_T^n 的级数。",
				},
			],
		};

		const mockFetch: typeof fetch = async (input, init) => {
			const url = String(input);
			if (url.endsWith("/api/speech/voices")) {
				return Response.json([
					{ id: "zf_xiaobei", engine: "kokoro", lang: ["zh"], description: "Mandarin female" },
					{ id: "zm_yunjian", engine: "kokoro", lang: ["zh"], description: "Mandarin male" },
				]);
			}
			if (url.endsWith("/api/walk")) return Response.json({ episode });
			if (url.endsWith("/api/speech/tts") && init?.body) {
				const parsed = JSON.parse(String(init.body)) as { text?: string };
				if (parsed.text) ttsPayloads.push(parsed.text);
				return Response.json({ error: "mock stop" }, { status: 503 });
			}
			return new Response("{}", { status: 503 });
		};

		const { doc } = await mountDom(createElement(AudioWalkView), "zh-CN", mockFetch);
		await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

		const dialogueEl = doc.querySelector('[data-testid="walk-dialogue-text"]')!;
		assert.ok(dialogueEl, "Expected walk-dialogue-text");
		assert.ok(dialogueEl.querySelectorAll(".katex").length >= 2, "Expected KaTeX rendering for t[cat]_T^n and [cat]_T^n");

		const replayBtn = [...doc.querySelectorAll("button")].find((b) => b.textContent?.includes("重听这一段")) as HTMLButtonElement;
		assert.ok(replayBtn);
		await act(async () => {
			replayBtn.click();
			await new Promise((r) => setTimeout(r, 20));
		});
		assert.ok(ttsPayloads.length >= 1, "Expected TTS request on replay");
		assert.match(ttsPayloads[0]!, /时间乘以总催化剂浓度的 n 次方/);
		assert.doesNotMatch(ttsPayloads[0]!, /[\[\]_^]/);
	});

	it("renders cleaned title, KaTeX formulas, and readable heat-band marks on SourceStudyPage", async () => {
		const { SourceStudyPage } = await import("../components/source-study-page.tsx");
		const study: GraphSourceStudy = {
			id: "src_bures",
			confidentMissNodeIds: [],
			name: "Bures_2016_Angew_order_in_catalyst_VTNA_10.1002-anie.201508983",
			points: 2,
			counts: { steady: 0, fresh: 0, taught: 0, unseen: 2, stuck: 0 },
			mastery: 0,
			learned: 0,
			conclusionCount: 1,
			stuck: 0,
			chapters: [
				{
					id: "chapter-1",
					title: "Mechanistic studies of catalytic reactions have become",
					order: 0,
					points: 1,
					counts: { steady: 0, fresh: 0, taught: 0, unseen: 1, stuck: 0 },
					mastery: 0,
					learned: 0,
					due: 0,
					doubts: 0,
					blindSpotNodeIds: ["n1"],
					conclusionNodeIds: ["n1"],
					parked: false,
					lessonNodeIds: ["n1"],
					probeNodeIds: ["n1"],
				},
				{
					id: "chapter-2",
					title: "Appendix",
					order: 1,
					points: 1,
					counts: { steady: 0, fresh: 0, taught: 0, unseen: 1, stuck: 0 },
					mastery: 0,
					learned: 0,
					due: 0,
					doubts: 0,
					blindSpotNodeIds: ["n2"],
					conclusionNodeIds: [],
					parked: false,
					lessonNodeIds: ["n2"],
					probeNodeIds: ["n2"],
				},
				{
					id: "unplaced",
					title: "未定位",
					order: 2,
					points: 0,
					counts: { steady: 0, fresh: 0, taught: 0, unseen: 0, stuck: 0 },
					mastery: 0,
					learned: 0,
					due: 0,
					doubts: 0,
					blindSpotNodeIds: [],
					conclusionNodeIds: [],
					parked: false,
					lessonNodeIds: [],
					probeNodeIds: [],
				},
			],
			continue: null,
			topConclusions: [
				{
					nodeId: "n1",
					title: "VTNA 变量时间归一化 t[cat]_T^n",
					statement: "将横轴改为 t[cat]_T^n 后，不同 [cat]_T^n 实验曲线重合即可读出级数 n。",
					fragileAssumption: "在活性催化剂浓度恒定且与 [cat]_T 成正比时成立。",
					chapterId: "chapter-1",
					chapterTitle: "Mechanistic studies of catalytic reactions have become",
					coverageCount: 2,
					estimatedMinutes: 5,
					status: "unseen",
					parked: false,
				},
			],
			parkedChapterIds: [],
			parkedNodeIds: [],
			doubtCount: 0,
			doubts: [],
			defenses: [],
			inference: {},
			propositions: {
				n1: { id: "n1", name: "VTNA 变量时间归一化 t[cat]_T^n", statement: "使用 t[cat]_T^n 归一化时间轴。", status: "unseen" },
				n2: { id: "n2", name: "实验浓度条件", statement: "总催化剂浓度 [cat]_T 保持不变。", status: "unseen" },
			},
			originalHref: "/read?sourceId=src_bures",
			attachment: undefined,
		};

		const router: AppRouterInstance = { bfcacheId: "study", back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
		const html = renderToStaticMarkup(
			createElement(AppRouterContext.Provider, {
				value: router,
				children: createElement(I18nProvider, {
					initialLocale: "zh-CN",
					children: createElement(ServerEventsProvider, {
						connect: () => ({ close() {}, onOpen() {}, onEvent() {} }),
						children: createElement(SourceStudyPage, { sourceId: "src_bures", initialStudy: study }),
					}),
				}),
			}),
		);
		const { document } = parseHTML(html);
		assert.equal(document.querySelector("h1")?.textContent, "Bures (2016) Angew order in catalyst VTNA");
		const topSection = document.querySelector('[data-testid="source-top-conclusions"]')!;
		assert.ok(topSection.querySelectorAll(".katex").length >= 3, "Expected KaTeX spans in top conclusions");
		const heatmapText = document.querySelector('[aria-label="全书热力带"]')?.textContent ?? "";
		assert.match(heatmapText, /正文/);
		assert.match(heatmapText, /附录/);
		assert.match(heatmapText, /未定位/);
	});
});

// ─── 3. Source title cleaning, chapter labels & /walk Chinese localization ───

describe("Source display titles & English paper chapter formatting", () => {
	it("cleans DOI, extensions, and underscores from academic source titles", () => {
		assert.equal(
			formatSourceDisplayTitle("Bures_2016_Angew_order_in_catalyst_VTNA_10.1002-anie.201508983"),
			"Bures (2016) Angew order in catalyst VTNA",
		);
		assert.equal(
			formatSourceDisplayTitle("G:\\docs\\Bures_2016_Angew_order_in_catalyst_VTNA_10.1002-anie.201508983.pdf"),
			"Bures (2016) Angew order in catalyst VTNA",
		);
		assert.equal(formatSourceDisplayTitle("聚合动力学_实验报告 (2).pdf"), "聚合动力学实验报告");
	});

	it("maps truncated English paper headings and standard sections to clear Chinese chapter labels & marks", () => {
		const truncated = "Mechanistic studies of catalytic reactions have become";
		assert.equal(isTruncatedEnglishSentenceHeading(truncated), true);
		assert.equal(isTruncatedEnglishSentenceHeading("Stochastic Calculus"), false);

		assert.equal(formatSourceChapterName(truncated), "正文");
		assert.equal(formatSourceChapterName(truncated, { locale: "zh-CN", fallbackTitle: "催化剂级数与 VTNA 分析" }), "正文 · 催化剂级数与 VTNA 分析");
		assert.equal(formatSourceChapterName("Appendix"), "附录");
		assert.equal(formatSourceChapterName("Supporting Information"), "附录");
		assert.equal(formatSourceChapterName("Abstract"), "摘要");

		assert.equal(formatSourceChapterMark(truncated), "正文");
		assert.equal(formatSourceChapterMark("正文 · 催化剂级数与 VTNA 分析"), "正文");
		assert.equal(formatSourceChapterMark("Appendix"), "附录");
		assert.equal(formatSourceChapterMark("未定位"), "未定位");
		assert.equal(formatSourceChapterMark("Stochastic Calculus"), "Sto");
	});
});

describe("Audio Walk zh-CN localization & translated-node preference", () => {
	it("applies cached zh-CN graph translations, prioritizes Chinese nodes, and schedules background translation for remaining English nodes", async () => {
		const nowIso = "2026-12-20T08:00:00.000Z";
		const englishNode: GraphNode = {
			id: "n_cat_cond",
			name: "Constant active catalyst condition",
			statement: "Active catalyst concentration remains proportional to total catalyst loading throughout the reaction.",
			aliases: [],
			createdAt: nowIso,
			provenance: [{ chatId: "src_1", messageId: "m1" }],
		};
		const untranslatedNode: GraphNode = {
			id: "n_untranslated",
			name: "Off-cycle catalyst deactivation",
			statement: "Irreversible catalyst decomposition alters the apparent order over long reaction times.",
			aliases: [],
			createdAt: nowIso,
			provenance: [{ chatId: "src_1", messageId: "m2" }],
		};
		const chains: GraphChain[] = [];
		const translations: Record<string, GraphNodeTranslation> = {
			n_cat_cond: {
				name: "活性催化剂浓度恒定条件",
				statement: "在反应过程中，活性催化剂浓度始终与总催化剂投料浓度 [cat]_T 保持正比。",
				sourceHash: nodeSourceHash(englishNode),
				updatedAt: nowIso,
			},
		};
		const triggeredLangs: string[] = [];

		const chats = new Map<string, ChatRecord>();
		const service = createAudioWalkService({
			chatStore: {
				createChat(title, kind) {
					const rec: ChatRecord = { id: "c1", title, ...(kind ? { kind } : {}), createdAt: nowIso, updatedAt: nowIso, messages: [] };
					chats.set(rec.id, rec);
					return rec;
				},
				getChat: (id) => chats.get(id) ?? null,
				listChats: (): ChatSummary[] => [],
				saveMessages: () => {},
			},
			graphStore: {
				readNodes: () => [untranslatedNode, englishNode],
				readChains: () => chains,
				readSources: () => [],
			},
			settingsStore: {
				readSettings: () => ({ appearance: { language: "zh-CN" }, graph: { propositionLanguage: "zh-CN" } } as never),
			},
			readLibraryDocs: () => [],
			localizeNodes: (nodes, targetLang) => localizeGraphNodes(nodes, targetLang === "zh-CN" ? translations : undefined, targetLang),
			triggerTranslation: (lang) => { triggeredLangs.push(lang); return true; },
			now: () => Date.parse("2026-12-26T10:00:00.000Z"),
		});

		const episode = await service.planEpisode({ locale: "zh-CN", maxStops: 1, fast: true });
		assert.match(episode.title, /活性催化剂浓度恒定条件/);
		assert.doesNotMatch(episode.title, /Constant active catalyst condition/);
		const firstDialogue = episode.segments.find((s) => s.kind === "dialogue")!;
		assert.equal(firstDialogue.lang, "zh");
		assert.match(firstDialogue.text, /活性催化剂浓度恒定条件/);
		assert.deepEqual(triggeredLangs, ["zh-CN"]);
	});
});

// ─── 4. /read file picker navigation ─────────────────────────────────────────

describe("/read bilingual reader file picker navigation", () => {
	it("routes main row click to /read?filePath=... even when studySourceId exists, and renders a separate 资料学习 link", async () => {
		const filePath = "G:\\学习资料\\Bures_2016_Angew_order_in_catalyst_VTNA_10.1002-anie.201508983.pdf";
		assert.equal(sourceReaderHref(filePath), `/read?filePath=${encodeURIComponent(filePath)}`);
		assert.equal(sourceStudyHref("src_bures"), "/sources/src_bures");

		const pushed: string[] = [];
		const router: AppRouterInstance = {
			bfcacheId: "reader-test",
			back() {},
			forward() {},
			refresh() {},
			push(href: string) { pushed.push(href); },
			replace() {},
			prefetch() {},
		};
		const roots: LibraryRoot[] = [
			{
				id: "root_1",
				path: "G:\\学习资料",
				addedAt: "2026-12-20T10:00:00.000Z",
				sync: true,
				lastScan: "2026-12-20T10:05:00.000Z",
				status: "idle",
				processed: 1,
				total: 1,
				changed: 1,
				files: [
					{
						filePath,
						mtimeMs: 1000,
						size: 4096,
						hash: "abc",
						status: "ready",
						chunks: 5,
						embedded: 5,
						studySourceId: "src_bures",
					},
				],
			},
		];

		const mockFetch: typeof fetch = async (input) => {
			if (String(input).startsWith("/api/library")) return Response.json({ roots });
			return new Response("{}", { status: 404 });
		};

		const { doc } = await mountDom(
			createElement(AppRouterContext.Provider, {
				value: router,
				children: createElement(SearchParamsContext.Provider, {
					value: new URLSearchParams(""),
					children: createElement(ReadPage),
				}),
			}),
			"zh-CN",
			mockFetch,
		);
		await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

		const rowBtn = doc.querySelector('[data-testid="reader-file"]') as HTMLButtonElement;
		assert.ok(rowBtn, "Expected reader-file button");
		assert.match(rowBtn.textContent ?? "", /Bures \(2016\) 催化剂级数分析（VTNA）/);

		await act(async () => { rowBtn.click(); });
		assert.deepEqual(pushed, [sourceReaderHref(filePath)], "Main row must navigate to bilingual reader, NOT source study");

		const studyLink = doc.querySelector('[data-testid="reader-file-study-link"]') as HTMLAnchorElement;
		assert.ok(studyLink, "Expected secondary 资料学习 link");
		assert.equal(studyLink.textContent, "资料学习");
		assert.equal(studyLink.getAttribute("href"), "/sources/src_bures");
	});
});
