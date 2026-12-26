import React, { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseHTML } from "linkedom";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { I18nProvider, createT } from "../lib/i18n/index.ts";
const zhT = createT("zh-CN");
import { normalizeDeepPracticePrompt } from "../components/quick-review-surface.tsx";
import { summarizeSystemOpeningPrompt } from "../components/chat.tsx";
import { Composer } from "../components/composer.tsx";
import { ToolCallCard, toolLabel } from "../components/artifacts/tool-call-card.tsx";
import { ActivitySection } from "../components/activity-dock.tsx";
import { CoverageMenuBody } from "../components/extraction-coverage.tsx";
import { DictationBar, useDictation, type Dictation } from "../components/dictation.tsx";
import { effectiveContextDisplay, formatContextMeasurement } from "../components/stats-bar.tsx";
import { buildEffectiveModelOverview } from "../components/settings/effective-models-overview.tsx";
import { partitionPairedDevices } from "../components/settings/device-pairing-section.tsx";
import { ANTIGRAVITY_PROVIDER, measuredContextTokens, type LhMessage } from "../src/core/index.ts";
import type { PairedDevice } from "../src/server/device-pairing.ts";

describe("ZX-M74 #1: 轻复习去推导提示词改写", () => {
	it("将含推导要求的旧引导词改写为直观判断与工程场景练习", () => {
		const rewritten = normalizeDeepPracticePrompt(
			"围绕「Eyring 方程」出一道需要完整推导的专项练习，先说明适用边界。",
			"Eyring 方程",
			"zh-CN",
		);
		assert.match(rewritten, /Eyring 方程/);
		assert.match(rewritten, /场景|直观判断/);
		assert.match(rewritten, /不需要手推长公式/);
		assert.doesNotMatch(rewritten, /完整推导/);

		const untouched = normalizeDeepPracticePrompt(
			"请先重讲「Eyring 方程」的关键前提，再用一个新情境检查我是否真正理解。",
			"Eyring 方程",
			"zh-CN",
		);
		assert.equal(untouched, "请先重讲「Eyring 方程」的关键前提，再用一个新情境检查我是否真正理解。");
	});
});

describe("ZX-M74 #2: 系统开场提示折叠、工具名中文化、已学完底栏与上下文计数", () => {
	it("折叠含 probe / sourceNodeId 的系统摸底开场提示，普通用户消息不折叠", () => {
		const rawProbe = [
			"给我做《PANA-NA理论报告》的整份快速摸底，共 10–12 题。直接出第一题，不需要先问学习目标或讲定义。每轮只发一张可作答的 probe 题卡。",
			"摸底题纲（章名 → 该章首题目标）：第 1 章 研究目标 → 跨温区能垒差。",
			"为每道题把实际考查的知识点 ID 写进 probe 的 sourceNodeId（取自会话带入的知识点），题面只显示自然语言。",
		].join("\n");
		const res = summarizeSystemOpeningPrompt(rawProbe, "zh-CN");
		assert.equal(res.isSystemPrompt, true);
		assert.equal(res.summary, "给我做《PANA-NA理论报告》的整份快速摸底，共 10–12 题。");
		assert.doesNotMatch(res.summary, /probe|sourceNodeId/);
		assert.match(res.fullText, /sourceNodeId/);

		const normal = summarizeSystemOpeningPrompt("为什么低温下动力学产物占优？", "zh-CN");
		assert.equal(normal.isSystemPrompt, false);
		assert.equal(normal.summary, "为什么低温下动力学产物占优？");
	});

const withZh = (child: React.ReactNode) => createElement(I18nProvider, { initialLocale: "zh-CN", children: child });

	it("将常见英文工具名映射为自然中文标签且不露出原始大写英文", () => {
		assert.equal(toolLabel("list_teaching_priorities", zhT), "查看优先学习清单");
		assert.equal(toolLabel("list_sessions", zhT), "查看历史课程");
		assert.equal(toolLabel("search_graph", zhT), "检索知识图谱");
		assert.equal(toolLabel("find_candidates", zhT), "检索知识图谱");
		assert.equal(toolLabel("show_source_figure", zhT), "展示原文图表");
		assert.equal(toolLabel("update_lesson_memory", zhT), "更新课堂记忆");

		const html = renderToStaticMarkup(
			withZh(
				createElement(ToolCallCard, {
					part: { type: "tool-list_teaching_priorities", state: "output-available", toolCallId: "tc1", input: {} },
				}),
			),
		);
		const summaryText = parseHTML(html).document.querySelector("summary")?.textContent ?? "";
		assert.match(summaryText, /查看优先学习清单/);
		assert.doesNotMatch(summaryText, /LIST TEACHING PRIORITIES|list_teaching_priorities/i);
	});

	it("已学完练习会话底栏：空输入显示归档收好，有输入切换为发送按钮，不显示下一题", () => {
		const emptyHtml = renderToStaticMarkup(
			withZh(
				createElement(Composer, {
					busy: false,
					value: "",
					onChange: () => {},
					onSend: () => {},
					onStop: () => {},
					canSend: false,
					nextProblem: false,
					completedArchiveAction: () => {},
					completedArchiveLabel: "归档收好",
					placeholder: "本次练习已收束，有疑问可继续追问…",
					clipboard: false,
				}),
			),
		);
		assert.match(emptyHtml, /本次练习已收束，有疑问可继续追问…/);
		assert.match(emptyHtml, /data-testid="archive-completed-button"/);
		assert.match(emptyHtml, /归档收好/);
		assert.doesNotMatch(emptyHtml, /data-testid="next-problem-button"/);

		const typedHtml = renderToStaticMarkup(
			withZh(
				createElement(Composer, {
					busy: false,
					value: "还有一个边界条件想问",
					onChange: () => {},
					onSend: () => {},
					onStop: () => {},
					canSend: true,
					nextProblem: false,
					completedArchiveAction: () => {},
					completedArchiveLabel: "归档收好",
					placeholder: "本次练习已收束，有疑问可继续追问…",
					clipboard: false,
				}),
			),
		);
		assert.doesNotMatch(typedHtml, /data-testid="archive-completed-button"/);
		assert.match(typedHtml, /aria-label="发送"/);
	});

	it("修复 Antigravity 累计 usage 导致的 1.8M / 1M 计数，取单轮增量并兜底不超限", () => {
		const agyMsg = (id: string, input: number, output: number, cacheRead: number): LhMessage & AssistantMessage => ({
			id,
			role: "assistant",
			api: "antigravity-cli",
			provider: ANTIGRAVITY_PROVIDER,
			model: "gemini-4-neon",
			stopReason: "stop",
			timestamp: 1,
			content: [{ type: "text", text: "ok" }],
			usage: {
				input,
				output,
				cacheRead,
				cacheWrite: 0,
				totalTokens: input + output + cacheRead,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		// Real Eyring chat progression: turn 61 -> turn 63 cumulative Antigravity CLI totals
		const msgs = [
			agyMsg("m61", 883_844, 35_267, 842_310),
			agyMsg("m63", 944_599, 36_820, 863_122),
		];
		const measured = measuredContextTokens(msgs);
		assert.equal(measured, (944_599 - 883_844) + (36_820 - 35_267) + (863_122 - 842_310));
		assert.equal(formatContextMeasurement(measured, 1_000_000, false), "83.1k / 1M");

		// Safety net when a raw measurement still exceeds model window limit
		const fallback = effectiveContextDisplay(1_844_541, 48_000, 1_000_000);
		assert.deepEqual(fallback, { tokens: 48_000, estimated: true });
		assert.equal(formatContextMeasurement(fallback.tokens, 1_000_000, fallback.estimated), "~48k / 1M");
	});
});

describe("ZX-M74 #3 & #4: 后台任务可点击抽屉与抽取菜单大白话", () => {
	it("后台任务空态始终可点击，点击后展开抽屉并显示友好空态提示", async () => {
		const dom = parseHTML("<html><body><div id='root'></div></body></html>");
		const saved = new Map(
			(["window", "document", "HTMLElement", "Element", "Node", "IS_REACT_ACT_ENVIRONMENT"] as const)
				.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
		);
		Object.assign(globalThis, {
			window: dom.window,
			document: dom.document,
			HTMLElement: dom.window.HTMLElement,
			Element: dom.window.Element,
			Node: dom.window.Node,
			IS_REACT_ACT_ENVIRONMENT: true,
		});
		const root = createRoot(dom.document.getElementById("root")!);
		try {
			await act(async () => {
				root.render(
					createElement(I18nProvider, {
						initialLocale: "zh-CN",
						children: createElement(ActivitySection, { feed: { jobs: [], extractions: [] } }),
					}),
				);
			});
			const toggle = dom.document.querySelector<HTMLButtonElement>('[data-testid="activity-drawer-toggle"]');
			assert.ok(toggle, "后台任务头部必须是可点击 button");
			assert.equal(toggle.tagName, "BUTTON");
			assert.equal(toggle.getAttribute("aria-pressed"), "false");
			assert.equal(dom.document.querySelector('[data-testid="activity-drawer"]'), null);

			await act(async () => {
				toggle.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
			});
			assert.equal(toggle.getAttribute("aria-pressed"), "true");
			const empty = dom.document.querySelector('[data-testid="activity-drawer-empty"]');
			assert.ok(empty);
			assert.match(empty.textContent ?? "", /当前没有进行中或近期的后台任务/);
		} finally {
			await act(async () => root.unmount());
			for (const [k, desc] of saved) {
				if (desc) Object.defineProperty(globalThis, k, desc);
				else Reflect.deleteProperty(globalThis, k);
			}
		}
	});

	it("会话菜单抽取区使用大白话中文，去掉词元黑话", () => {
		const html = renderToStaticMarkup(
			createElement(I18nProvider, {
				initialLocale: "zh-CN",
				children: createElement(CoverageMenuBody, {
					coverage: {
						totalMessages: 20,
						coveredCount: 7,
						uncoveredCount: 13,
						coveredTokens: 5000,
						uncoveredTokens: 1300,
						running: false,
						lastFoldedAt: null,
					},
					extracting: false,
					onExtract: () => {},
				}),
			}),
		);
		assert.match(html, /本节还有 13 条对话未入图/);
		assert.match(html, /提炼知识点/);
		assert.match(html, /将本节新讨论整理为知识图谱节点/);
		assert.doesNotMatch(html, /词元/);
	});
});

describe("ZX-M74 #5: 本地 STT 优先不请求 /api/stt/token，手机端语音按钮防挤断", () => {
	it("本地语音服务健康时不触发 /api/stt/token 请求，彻底消除 503 刷屏", async () => {
		const dom = parseHTML("<html><body><div id='root'></div></body></html>");
		const requestedUrls: string[] = [];
		const saved = new Map(
			(["React", "window", "document", "CustomEvent", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const)
				.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
		);
		Object.assign(globalThis, {
			React,
			window: dom.window,
			document: dom.document,
			CustomEvent: dom.window.CustomEvent,
			IS_REACT_ACT_ENVIRONMENT: true,
			fetch: async (url: RequestInfo | URL) => {
				const s = String(url);
				requestedUrls.push(s);
				if (s === "/api/speech/health") return Response.json({ ok: true });
				if (s === "/api/stt/token") return Response.json({ message: "no key" }, { status: 503 });
				return Response.json({});
			},
		});
		const root = createRoot(dom.document.getElementById("root")!);
		let latest!: Dictation;
		function Probe() {
			latest = useDictation({ append: () => {} });
			return null;
		}
		try {
			await act(async () => {
				root.render(createElement(I18nProvider, { initialLocale: "zh-CN", children: createElement(Probe) }));
			});
			assert.equal(latest.engine, "local");
			assert.ok(requestedUrls.includes("/api/speech/health"));
			assert.equal(requestedUrls.includes("/api/stt/token"), false, "本地 STT 可用时绝不能预热 Deepgram token");
		} finally {
			await act(async () => root.unmount());
			for (const [k, desc] of saved) {
				if (desc) Object.defineProperty(globalThis, k, desc);
				else Reflect.deleteProperty(globalThis, k);
			}
		}
	});

	it("手机端语音按钮在窄屏隐藏文字仅保留清晰图标与状态点，宽屏显示完整文字", () => {
		const dummyDictation: Dictation = {
			phase: "idle",
			engine: "local",
			destinationId: "main",
			toggleFor: () => {},
			finishFor: async () => {},
			error: null,
			levelRef: { current: 0 },
			active: false,
			toggle: () => {},
			stop: () => {},
			finish: async () => {},
			cancel: () => {},
			clearError: () => {},
		};
		const html = renderToStaticMarkup(
			createElement(I18nProvider, {
				initialLocale: "zh-CN",
				children: createElement(DictationBar, { dictation: dummyDictation }),
			}),
		);
		assert.match(html, /aria-label="语音输入 · 本地"/);
		assert.match(html, /data-testid="dictation-status-dot"/);
		assert.match(html, /hidden max-w-full truncate sm:inline">语音输入 · 本地</);
	});
});

describe("ZX-M74 #6 & 补充项: 场景生效模型总览 + 已配对设备默认折叠已撤销记录", () => {
	it("一页汇总全部 7 个场景的当前生效模型与影响范围", () => {
		const rows = buildEffectiveModelOverview({
			catalog: {
				defaults: null,
				slots: {
					strong: { model: { provider: "antigravity", id: "gemini-4-neon" }, thinkingLevel: "medium" },
					cheap: { model: { provider: "openrouter", id: "google/gemini-3-flash" }, thinkingLevel: "low" },
					vision: { model: { provider: "antigravity", id: "claude-sonnet-4" }, thinkingLevel: "low" },
				},
			},
			defaults: {
				language: { provider: "antigravity", id: "gemini-4-helium" },
				imageGeneration: { provider: "custom", id: "gemini-3-pro-image" },
				speechTidy: { provider: "openrouter", id: "google/gemini-3-flash" },
			},
			providers: [
				{ id: "antigravity", name: "Antigravity" },
				{ id: "openrouter", name: "OpenRouter" },
				{ id: "custom", name: "本地网关" },
			],
			speech: { healthy: true, installed: true, engines: ["sensevoice"], voxLoaded: false },
			locale: "zh-CN",
		});
		assert.deepEqual(
			rows.map((r) => r.id),
			["strong", "cheap", "vision", "language", "visual", "speechTidy", "speech"],
		);
		assert.match(rows.find((r) => r.id === "strong")!.effective, /gemini-4-neon.*Antigravity/);
		assert.match(rows.find((r) => r.id === "cheap")!.effective, /gemini-3-flash.*OpenRouter/);
		assert.match(rows.find((r) => r.id === "vision")!.effective, /claude-sonnet-4/);
		assert.match(rows.find((r) => r.id === "language")!.effective, /gemini-4-helium/);
		assert.match(rows.find((r) => r.id === "visual")!.effective, /gemini-3-pro-image/);
		assert.match(rows.find((r) => r.id === "speechTidy")!.effective, /gemini-3-flash/);
		assert.match(rows.find((r) => r.id === "speech")!.effective, /SenseVoice 运行中/);
		assert.ok(rows.every((r) => r.scope.length > 5), "每个场景都应注明影响范围");
	});

	it("已配对设备默认分离生效设备与历史已撤销设备", () => {
		const devices: PairedDevice[] = [
			{ id: "d1", name: "Pixel 9", platform: "android", createdAt: "2026-12-20T00:00:00Z", lastUsedAt: "2026-12-26T00:00:00Z" },
			{ id: "d2", name: "ZX-M42 安卓协议验收", platform: "android", createdAt: "2026-12-10T00:00:00Z", revokedAt: "2026-12-11T00:00:00Z" },
			{ id: "d3", name: "公网浏览器", platform: "browser", createdAt: "2026-12-12T00:00:00Z", revokedAt: "2026-12-13T00:00:00Z" },
		];
		const { active, revoked } = partitionPairedDevices(devices);
		assert.deepEqual(active.map((d) => d.id), ["d1"]);
		assert.deepEqual(revoked.map((d) => d.id), ["d2", "d3"]);
	});
});
