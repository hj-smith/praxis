import React, { act, createElement } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";

const fixtureDir = mkdtempSync(join(tmpdir(), "lh-zx-m75-"));
process.env.LH_DATA_DIR = fixtureDir;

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

const { default: ReadPage } = await import("../app/read/page.tsx");
const { I18nProvider } = await import("../lib/i18n/index.ts");
const {
	cleanSpacedPdfText,
	formatSourceDisplayTitle,
	isSpacedLatinCoverNoise,
	sourceReaderHref,
} = await import("../src/core/source-study.ts");
const {
	resetSourceTitleTranslationRuntimeForTests,
	scheduleSourceTitleTranslation,
	sourceDisplayName,
	writeSourceTitleTranslation,
} = await import("../src/server/source-name.ts");
const { graphSourceStudy } = await import("../src/server/source-study.ts");
const {
	collectMissionPickerSources,
	getMissionDetail,
	listMissionsOverview,
	saveMission,
} = await import("../src/server/missions.ts");
const { recentSourceSkimActions, todayActionsResponse } = await import("../src/server/today-actions.ts");
const { localizeRecallSuggestions } = await import("../src/server/recall.ts");
const { cleanWalkText, createAudioWalkService, sanitizeWalkLibraryDoc } = await import("../src/server/audio-walk.ts");
const { graphStore } = await import("../src/store/graph.ts");
const { chatStore } = await import("../src/store/chats.ts");

import type { Locale } from "../lib/i18n/index.ts";
import type { ChatRecord, ChatSummary, GraphNode, LibraryRoot } from "../src/core/index.ts";
import type { RecallDocument, RecallResult } from "../src/core/recall.ts";

let cleanupDom: (() => Promise<void>) | undefined;
afterEach(async () => {
	await cleanupDom?.();
	cleanupDom = undefined;
	resetSourceTitleTranslationRuntimeForTests();
});
after(() => {
	rmSync(fixtureDir, { recursive: true, force: true });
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

const RAW_BURES_NAME = "Bures__2016_Angew_order_in__catalyst_VTNA_10.1002-anie.201508983";
const RAW_BURES_PATH = `N:\\Claude\\learnharness\\data\\attachments\\2026-12-21\\${RAW_BURES_NAME}.pdf`;

// ─── 1 & 2. Source title normalization, Chinese display names & Studio sources ─

describe("1 & 2. Chinese display titles & Studio reference sources", () => {
	it("cleans double-underscore DOI filenames into readable zh-CN titles while keeping clean en titles", () => {
		assert.equal(
			formatSourceDisplayTitle(RAW_BURES_NAME),
			"Bures (2016) Angew order in catalyst VTNA",
		);
		assert.equal(
			formatSourceDisplayTitle(RAW_BURES_NAME, { locale: "en" }),
			"Bures (2016) Angew order in catalyst VTNA",
		);
		const zhTitle = formatSourceDisplayTitle(RAW_BURES_NAME, { locale: "zh-CN" });
		assert.equal(zhTitle, "Bures (2016) 催化剂级数分析（VTNA）");
		assert.doesNotMatch(zhTitle, /__|10\.1002|\.pdf/i);
		// Idempotent when already localized
		assert.equal(formatSourceDisplayTitle(zhTitle, { locale: "zh-CN" }), zhTitle);
	});

	it("prefers cached source title translation and supports background backfill into source-titles.json", async () => {
		const rawPaper = "N:\\Claude\\learnharness\\data\\attachments\\2026-12-21\\Blackmond_2005_Angew_reaction_progress_kinetic_analysis_RPKA.pdf";
		const deterministicZh = sourceDisplayName(rawPaper, new Map(), "zh-CN");
		assert.equal(deterministicZh, "Blackmond (2005) 反应进程动力学分析（RPKA）");
		assert.equal(sourceDisplayName(rawPaper, new Map(), "en"), "Blackmond (2005) Angew reaction progress kinetic analysis RPKA");

		// Schedule background translation with mocked LLM completion
		let calls = 0;
		const scheduled = scheduleSourceTitleTranslation("Blackmond (2005) Angew reaction progress kinetic analysis RPKA", {
			complete: async () => {
				calls++;
				return "Blackmond (2005) 反应进程动力学解析（RPKA）";
			},
		});
		assert.equal(scheduled, true);
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(calls, 1);
		// Now sourceDisplayName prefers the cached translation
		assert.equal(sourceDisplayName(rawPaper, new Map(), "zh-CN"), "Blackmond (2005) 反应进程动力学解析（RPKA）");

		// Explicit writeSourceTitleTranslation works for arbitrary titles without glossary hits
		const obscurePath = "N:\\docs\\Jones_2024_Zymurgy_Xyz_10.1021-jacs.0001.pdf";
		writeSourceTitleTranslation("Jones (2024) Zymurgy Xyz", "Jones (2024) 发酵动力学专题");
		assert.equal(sourceDisplayName(obscurePath, new Map(), "zh-CN"), "Jones (2024) 发酵动力学专题");
	});

	it("cleans Studio picker sources, saved mission sourceRefs, /sources/[id], and Today quick-skim titles", async () => {
		const at = "2026-12-21T08:00:00.000Z";
		graphStore.upsertSource({ id: "src_bures_m75", filePath: RAW_BURES_PATH, importedAt: at });
		graphStore.appendNode({
			id: "n_bures_m75_1",
			name: "归一化时间尺度叠加",
			statement: "在 t[cat]_T^n 横轴上重合不同催化剂负载量曲线即可直接读出催化剂级数。",
			aliases: ["Normalized time scale overlay"],
			createdAt: at,
			provenance: [{ chatId: "src_bures_m75", messageId: "" }],
		});

		const pickerZh = collectMissionPickerSources("zh-CN");
		const buresPicker = pickerZh.find((s) => s.id === "src_bures_m75");
		assert.ok(buresPicker, "Expected Bures source in studio picker");
		assert.equal(buresPicker.label, "Bures (2016) 催化剂级数分析（VTNA）");
		assert.doesNotMatch(buresPicker.label, /__|10\.1002/);

		const pickerEn = collectMissionPickerSources("en");
		assert.equal(pickerEn.find((s) => s.id === "src_bures_m75")?.label, "Bures (2016) Angew order in catalyst VTNA");

		// Saved mission carrying legacy raw double-underscore DOI label is cleaned on read
		saveMission({
			id: "msn_m75_raw_ref",
			title: "VTNA 级数验证",
			objective: "核验催化剂级数测定方案",
			deliverableType: "experiment_plan",
			createdAt: at,
			updatedAt: at,
			sourceIds: ["src_bures_m75"],
			frontier: [
				{
					id: "n_bures_m75_1",
					nodeId: "n_bures_m75_1",
					title: "归一化时间尺度叠加",
					statement: "使用归一化时间尺度叠加。",
					depth: 0,
					dependsOn: [],
					readiness: "unverified_source",
					sourceRef: {
						sourceId: "src_bures_m75",
						filePath: RAW_BURES_PATH,
						page: 2,
						label: `${RAW_BURES_NAME} · p.2`,
					},
				},
			],
			draftMarkdown: "# VTNA",
		});

		const overview = listMissionsOverview({ locale: "zh-CN" });
		const savedInOverview = overview.missions.find((m) => m.id === "msn_m75_raw_ref");
		assert.equal(savedInOverview?.frontier[0]?.sourceRef?.label, "Bures (2016) 催化剂级数分析（VTNA） · p.2");
		const detail = getMissionDetail("msn_m75_raw_ref", "zh-CN");
		assert.equal(detail?.mission.frontier[0]?.sourceRef?.label, "Bures (2016) 催化剂级数分析（VTNA） · p.2");

		// /sources/[id] study payload uses readable Chinese title in zh-CN and clean English title in en
		const studyZh = await graphSourceStudy("src_bures_m75", Date.parse(at), "zh-CN");
		assert.equal(studyZh?.name, "Bures (2016) 催化剂级数分析（VTNA）");
		const studyEn = await graphSourceStudy("src_bures_m75", Date.parse(at), "en");
		assert.equal(studyEn?.name, "Bures (2016) Angew order in catalyst VTNA");

		// Today quick-skim action uses readable Chinese title
		const skim = recentSourceSkimActions(
			() => ({
				sources: [{ id: "src_bures_m75", kind: "notes", label: RAW_BURES_NAME, filePath: RAW_BURES_PATH, createdAt: at }],
			}),
			"zh-CN",
		);
		assert.equal(skim.actions.length, 1);
		assert.match(skim.actions[0]!.title, /2 分钟资料快筛 · Bures \(2016\) 催化剂级数分析/);
		assert.doesNotMatch(skim.actions[0]!.title, /__|10\.1002/);
	});
});

// ─── 3. Home "今天 → 你可能想学" truncated English sentence cleanup ───────────

describe("3. Home '今天 → 你可能想学' suggestion localization & cleanup", () => {
	it("replaces truncated English prose headings with translated Chinese node names or Chinese source titles in zh-CN", () => {
		const nodes: GraphNode[] = [
			{
				id: "n_initial_rate",
				name: "初始速率法催化剂级数分析",
				statement: "初始速率法测定催化剂级数时，将初始反应速率对总催化剂浓度作图。",
				aliases: ["Initial rates catalyst order analysis"],
				createdAt: "2026-12-21T08:00:00.000Z",
				provenance: [{ chatId: "src_2a5b79ee67ba", messageId: "" }],
			},
		];
		const sources = [
			{
				id: "src_2a5b79ee67ba",
				filePath: RAW_BURES_PATH,
			},
		];
		const rawSuggestions: RecallResult[] = [
			{
				kind: "source",
				id: "src_87f4d11035d4:1:92e9084f6a43d357",
				title: "Mechanistic studies of catalytic reactions have become",
				snippet: "For initial rates, two main analyses are performed: initial rates against [cat]Tn to determine catalyst order.",
				score: 9.5,
				reasons: [{ code: "match", detail: "催化剂级数分析" }],
				location: {
					filePath: RAW_BURES_PATH,
					page: 1,
					heading: "Mechanistic studies of catalytic reactions have become",
				},
			},
			{
				kind: "source",
				id: "src_87f4d11035d4:1:0e1debe72b8f0f7f",
				title: "Mechanistic studies of catalytic reactions have become",
				snippet: "# Mechanistic studies of catalytic reactions have become more common in academia and industry.",
				score: 8.2,
				reasons: [{ code: "match", detail: "催化剂级数分析" }],
				location: {
					filePath: RAW_BURES_PATH,
					page: 1,
					heading: "Mechanistic studies of catalytic reactions have become",
				},
			},
			{
				kind: "source",
				id: "src_e5d08c4b0add:5:a9f73ed3c0647b64",
				title: "S I N G U L O S D I E S S I N G U L A S V I T A S",
				snippet: "S I N G U L O S D I E S S I N G U L A S V I T A S",
				score: 7.0,
				reasons: [{ code: "match", detail: "自省" }],
				location: {
					filePath: "N:\\Claude\\learnharness\\data\\attachments\\2026-12-24\\一日一生（4.0版） (2).pdf",
					page: 5,
				},
			},
			{
				kind: "source",
				id: "src_e5d08c4b0add:5:55dec4a8950f1cef",
				title: "一 日 一 生 / 论 自 我 之 审 问",
				snippet: "一 生 太 长 ， 无 从 下 手 ； 一 日 刚 好 ， 可 以 开 始",
				score: 6.5,
				reasons: [{ code: "match", detail: "自省" }],
				location: {
					filePath: "N:\\Claude\\learnharness\\data\\attachments\\2026-12-24\\一日一生（4.0版） (2).pdf",
					page: 5,
					heading: "一 日 一 生 / 论 自 我 之 审 问",
				},
			},
			{
				kind: "source",
				id: "src_orphan:1:deadbeef",
				title: "Mechanistic studies of catalytic reactions have become",
				snippet: "Some orphan truncated heading with no filePath.",
				score: 5.0,
				reasons: [{ code: "match", detail: "测试" }],
			},
		];

		const localizedZh = localizeRecallSuggestions(rawSuggestions, {
			targetLang: "zh-CN",
			nodes,
			sources,
			libraryNames: new Map(),
		});

		// None of the suggestions may expose the truncated English sentence or spaced-out Latin cover noise
		for (const item of localizedZh) {
			assert.doesNotMatch(item.title, /Mechanistic studies of catalytic reactions have become/i);
			assert.doesNotMatch(item.title, /S I N G U L O S/);
			if (item.location && "heading" in item.location && item.location.heading) {
				assert.doesNotMatch(item.location.heading, /Mechanistic studies of catalytic reactions have become/i);
			}
		}

		// First Bures chunk overlaps "initial rates" + "catalyst order" -> uses translated Chinese node name
		assert.equal(localizedZh[0]?.title, "初始速率法催化剂级数分析");
		assert.equal(localizedZh[0]?.location && "heading" in localizedZh[0].location ? localizedZh[0].location.heading : undefined, undefined);

		// Second Bures chunk falls back to clean Chinese source display title
		assert.equal(localizedZh[1]?.title, "Bures (2016) 催化剂级数分析（VTNA）");

		// Cover-only Latin chunk falls back to clean book title "一日一生（4.0版）"
		assert.equal(localizedZh[2]?.title, "一日一生（4.0版）");

		// Spaced CJK heading & snippet are compacted cleanly
		assert.equal(localizedZh[3]?.title, "一日一生 / 论自我之审问");
		assert.equal(localizedZh[3]?.snippet, "一生太长，无从下手；一日刚好，可以开始");

		// Orphan truncated English suggestion with no source/node replacement is filtered out
		assert.equal(localizedZh.find((item) => item.id === "src_orphan:1:deadbeef"), undefined);

		// English mode preserves original results
		const untouchedEn = localizeRecallSuggestions(rawSuggestions, {
			targetLang: "en",
			nodes,
			sources,
			libraryNames: new Map(),
		});
		assert.equal(untouchedEn[0]?.title, "Mechanistic studies of catalytic reactions have become");
	});

	it("sanitizes truncated English pending session titles in todayActionsResponse under zh-CN", async () => {
		const chat = chatStore.createChat("Mechanistic studies of catalytic reactions have become");
		chatStore.saveMessages(chat.id, [
			{
				id: "m_user_1",
				role: "user",
				content: "请讲一下",
				timestamp: Date.now() - 1000,
			},
			{
				id: "m_asst_1",
				role: "assistant",
				content: [{ type: "text", text: "你觉得活性催化剂浓度为什么必须恒定？" }],
				timestamp: Date.now(),
				api: "faux",
				provider: "synthetic",
				model: "test",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
			},
		] as never);

		const res = todayActionsResponse(new Request("http://local/api/today/actions?budget=5&locale=zh-CN"));
		const body = await res.json() as { primary?: { title?: string } | null };
		assert.ok(body.primary?.title);
		assert.doesNotMatch(body.primary!.title!, /Mechanistic studies of catalytic reactions have become/i);
	});
});

// ─── 4. /read hides local absolute disk paths ────────────────────────────────

describe("4. /read bilingual reader hides local disk paths and shows readable metadata", () => {
	it("shows Chinese display title and clean format/date metadata without any drive letter or backslash path", async () => {
		const htmlPath = "N:\\Claude\\learnharness\\data\\attachments\\2026-12-17\\PANA-NA_理论报告_合订本_v3.0_20261217.html";
		const pushed: string[] = [];
		const router: AppRouterInstance = {
			bfcacheId: "m75-read",
			back() {},
			forward() {},
			refresh() {},
			push(href: string) { pushed.push(href); },
			replace() {},
			prefetch() {},
		};
		const roots: LibraryRoot[] = [
			{
				id: "root_bures",
				path: RAW_BURES_PATH,
				addedAt: "2026-12-21T06:13:17.715Z",
				sync: true,
				lastScan: "2026-12-27T00:13:52.998Z",
				status: "idle",
				processed: 1,
				total: 1,
				changed: 0,
				files: [
					{
						filePath: RAW_BURES_PATH,
						mtimeMs: 1797833595365,
						size: 2910312,
						hash: "2a5b79ee",
						status: "ready",
						chunks: 36,
						embedded: 36,
						studySourceId: "src_bures_m75",
					},
				],
			},
			{
				id: "root_html",
				path: htmlPath,
				addedAt: "2026-12-17T09:51:05.926Z",
				sync: true,
				lastScan: "2026-12-27T00:13:52.589Z",
				status: "idle",
				processed: 1,
				total: 1,
				changed: 0,
				files: [
					{
						filePath: htmlPath,
						mtimeMs: 1797501052112,
						size: 9846240,
						hash: "61cf8193",
						status: "ready",
						chunks: 68,
						embedded: 68,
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

		const rows = [...doc.querySelectorAll('[data-testid="reader-file"]')] as HTMLButtonElement[];
		assert.equal(rows.length, 2);

		const allText = doc.body.textContent ?? "";
		assert.match(allText, /Bures \(2016\) 催化剂级数分析（VTNA）/);
		assert.match(allText, /PDF · 2026-12-21/);
		assert.match(allText, /HTML · 2026-12-17/);
		// Absolutely NO local drive letters or backslash paths in rendered text!
		assert.doesNotMatch(allText, /[A-Za-z]:\\/);
		assert.doesNotMatch(allText, /data\\attachments/i);
		assert.doesNotMatch(allText, /__/);

		await act(async () => { rows[0]!.click(); });
		assert.deepEqual(pushed, [sourceReaderHref(RAW_BURES_PATH)]);
	});
});

// ─── 5. Audio Walk (/walk) PDF spaced CJK & Latin cover text cleaning ────────

describe("5. Audio Walk PDF spaced-CJK & Latin cover text cleaning", () => {
	it("collapses spaced CJK characters and strips spaced Latin cover strings", () => {
		const rawCover = "《论 自 我 之 审 问》 S I N G U L O S D I E S S I N G U L A S V I T A S s i v e d e i n t e r r o g a t i o n e s u i";
		assert.equal(cleanWalkText(rawCover, "zh-CN"), "《论自我之审问》");
		assert.equal(cleanSpacedPdfText(rawCover, { locale: "zh-CN" }), "《论自我之审问》");

		const rawPassage = "## 论 自 我 之 审 问\n\nS I N G U L O S D I E S S I N G U L A S V I T A S\n\ns i v e d e i n t e r r o g a t i o n e s u i\n\n一 生 太 长 ， 无 从 下 手 ； 一 日 刚 好 ， 可 以 开 始\n\n❦\n\n二 〇 二 六 年 秋";
		const cleanedPassage = cleanWalkText(rawPassage, "zh-CN");
		assert.match(cleanedPassage, /论自我之审问/);
		assert.match(cleanedPassage, /一生太长，无从下手；一日刚好，可以开始/);
		assert.match(cleanedPassage, /二〇二六年秋/);
		assert.doesNotMatch(cleanedPassage, /S I N G U L O S|s i v e|自 我|一 生|❦/);

		assert.equal(isSpacedLatinCoverNoise("S I N G U L O S D I E S S I N G U L A S V I T A S"), true);
		assert.equal(isSpacedLatinCoverNoise("《论自我之审问》"), false);

		// Cover-only Latin library doc is dropped cleanly
		const dropped = sanitizeWalkLibraryDoc(
			{
				kind: "source",
				id: "src_cover_only",
				title: "S I N G U L O S D I E S S I N G U L A S V I T A S",
				text: "S I N G U L O S D I E S S I N G U L A S V I T A S",
				location: { filePath: "N:\\Claude\\learnharness\\data\\attachments\\2026-12-24\\一日一生（4.0版） (2).pdf", page: 5 },
			},
			"zh-CN",
			new Map(),
		);
		assert.equal(dropped, null);
	});

	it("produces clean Audio Walk episode segments from PDF-extracted library chunks without spaced CJK or Latin cover noise", async () => {
		const nowIso = "2026-12-26T10:00:00.000Z";
		const chats = new Map<string, ChatRecord>();
		const docs: RecallDocument[] = [
			{
				kind: "source",
				id: "src_cover:1",
				title: "S I N G U L O S D I E S S I N G U L A S V I T A S",
				text: "S I N G U L O S D I E S S I N G U L A S V I T A S s i v e d e i n t e r r o g a t i o n e s u i",
				location: { filePath: "N:\\Claude\\learnharness\\data\\attachments\\2026-12-24\\一日一生（4.0版） (2).pdf", page: 1 },
			},
			{
				kind: "source",
				id: "src_book:2",
				title: "《论 自 我 之 审 问》",
				text: "S I N G U L O S D I E S S I N G U L A S V I T A S s i v e d e i n t e r r o g a t i o n e s u i\n一 生 太 长 ， 无 从 下 手 ； 一 日 刚 好 ， 可 以 开 始 。 每 日 审 问 自 己 的 判 断 与 行 动 边 界 。",
				location: { filePath: "N:\\Claude\\learnharness\\data\\attachments\\2026-12-24\\一日一生（4.0版） (2).pdf", page: 2 },
			},
		];

		const service = createAudioWalkService({
			chatStore: {
				createChat(title, kind) {
					const rec: ChatRecord = { id: "c_walk", title, ...(kind ? { kind } : {}), createdAt: nowIso, updatedAt: nowIso, messages: [] };
					chats.set(rec.id, rec);
					return rec;
				},
				getChat: (id) => chats.get(id) ?? null,
				listChats: (): ChatSummary[] => [],
				saveMessages: () => {},
			},
			graphStore: {
				readNodes: () => [],
				readChains: () => [],
				readSources: () => [],
			},
			settingsStore: {
				readSettings: () => ({ appearance: { language: "zh-CN" }, graph: { propositionLanguage: "zh-CN" } } as never),
			},
			readLibraryDocs: () => docs,
			now: () => Date.parse(nowIso),
		});

		const episode = await service.planEpisode({ locale: "zh-CN", maxStops: 2, fast: true });
		assert.equal(episode.unverifiedSourceCount, 1);

		const allWalkText = [
			episode.title,
			...episode.segments.flatMap((seg) =>
				seg.kind === "dialogue"
					? [seg.text]
					: [seg.question, seg.scaffoldHint, seg.modelExplanation, seg.sourceRef?.title ?? "", seg.sourceRef?.snippet ?? ""],
			),
		].join("\n");

		assert.match(allWalkText, /论自我之审问/);
		assert.match(allWalkText, /一生太长，无从下手；一日刚好，可以开始/);
		assert.doesNotMatch(allWalkText, /论 自 我|自 我 之|一 生 太 长/);
		assert.doesNotMatch(allWalkText, /S I N G U L O S|s i v e d e|i n t e r r o g a t i o n e/);
	});
});
