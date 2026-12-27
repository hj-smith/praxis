import React, { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseHTML } from "linkedom";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { I18nProvider, createT } from "../lib/i18n/index.ts";
import { zhGraph } from "../lib/i18n/graph.ts";
import {
	ModelServicesPanel,
	matchPurposePin,
	normalizeProviderKey,
	purposeAllowsModel,
} from "../components/settings/model-services.tsx";
import { EffectiveModelsOverview } from "../components/settings/effective-models-overview.tsx";
import { KeysSection } from "../components/settings/keys-section.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { ActivitySection, localizeActivityError } from "../components/activity-dock.tsx";
import { WorkerResultDetails } from "../components/artifacts/worker-result-presentation.tsx";
import { resolveProvisionalModelDisplay } from "../components/chat.tsx";
import { edgeVoiceLabel, formatWalkVoiceLabel, type WalkVoiceDescriptor } from "../src/core/audio-walk.ts";
import { edgeVoices } from "../src/server/edge-tts.ts";
import type { LhMessage, ModelCatalogResponse } from "../src/core/index.ts";

const withZh = (child: React.ReactNode) =>
	createElement(I18nProvider, { initialLocale: "zh-CN", children: child });

function setupDom(customFetch?: typeof globalThis.fetch) {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	const keys = [
		"React",
		"window",
		"document",
		"HTMLElement",
		"Element",
		"Node",
		"Event",
		"CustomEvent",
		"IS_REACT_ACT_ENVIRONMENT",
		"fetch",
	] as const;
	const saved = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
	Object.assign(globalThis, {
		React,
		window: dom.window,
		document: dom.document,
		HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element,
		Node: dom.window.Node,
		Event: dom.window.Event,
		CustomEvent: dom.window.CustomEvent,
		IS_REACT_ACT_ENVIRONMENT: true,
		...(customFetch ? { fetch: customFetch } : {}),
	});
	const root = createRoot(dom.document.getElementById("root")!);
	return {
		dom,
		root,
		async cleanup() {
			await act(async () => root.unmount());
			for (const [k, desc] of saved) {
				if (desc) Object.defineProperty(globalThis, k, desc);
				else Reflect.deleteProperty(globalThis, k);
			}
		},
	};
}

describe("ZX-M75 #1: 模型服务「图示」与「语音整理」一致性及 provider 大小写归一化匹配", () => {
	it("normalizeProviderKey & matchPurposePin 支持大小写、空白与服务商显示名归一化", () => {
		assert.equal(normalizeProviderKey(" Antigravity "), "antigravity");
		assert.equal(purposeAllowsModel("visual", "antigravity"), true);
		assert.equal(purposeAllowsModel("visual", "Antigravity"), true);
		assert.equal(purposeAllowsModel("speechTidy", "antigravity"), true);
		assert.equal(purposeAllowsModel("imageGeneration", "antigravity"), false);
		assert.equal(purposeAllowsModel("webResearch", "antigravity"), false);

		const options = [
			{ provider: "antigravity", id: "gemini-helium-low", supportedLevels: ["low", "medium"] },
			{ provider: "custom", id: "codex/gpt-image-2", supportedLevels: [] },
		];
		const providers = [
			{ id: "antigravity", name: "Antigravity" },
			{ id: "custom", name: "Magpie" },
		];

		assert.equal(
			matchPurposePin({ provider: "antigravity", id: "gemini-helium-low" }, options, providers)?.id,
			"gemini-helium-low",
		);
		assert.equal(
			matchPurposePin({ provider: "Antigravity", id: "gemini-helium-low" }, options, providers)?.provider,
			"antigravity",
		);
		assert.equal(
			matchPurposePin({ provider: " ANTIGRAVITY ", id: "GEMINI-HELIUM-LOW" }, options, providers)?.id,
			"gemini-helium-low",
		);
		assert.equal(
			matchPurposePin({ provider: "Magpie", id: "codex/gpt-image-2" }, options, providers)?.provider,
			"custom",
		);
	});

	it("ModelServicesPanel 中「图示」与「语音整理」同选 Antigravity 时均正常匹配，不误报不可用", async () => {
		const env = setupDom(async (input) => {
			const url = String(input);
			if (url === "/api/model-services") {
				return Response.json({
					providers: [
						{
							id: "antigravity",
							name: "Antigravity",
							type: "cli",
							enabled: true,
							managed: false,
							models: [{ id: "gemini-helium-low", enabled: true, levels: ["low", "medium"] }],
						},
					],
					defaults: {
						visual: { provider: "Antigravity", id: "gemini-helium-low", thinkingLevel: "low" },
						speechTidy: { provider: "antigravity", id: "gemini-helium-low", thinkingLevel: "low" },
					},
					available: [
						{
							provider: "antigravity",
							id: "gemini-helium-low",
							name: "Gemini Helium Low",
							reasoning: true,
							input: ["text"],
							supportedLevels: ["low", "medium"],
							cost: null,
							contextWindow: 1_000_000,
							maxTokens: 65_536,
						},
					],
					addable: [],
				});
			}
			return Response.json({});
		});
		try {
			await act(async () => {
				env.root.render(withZh(createElement(ModelServicesPanel)));
			});
			const visualSelect = env.dom.document.querySelector<HTMLSelectElement>('select[aria-label="图示"]');
			const tidySelect = env.dom.document.querySelector<HTMLSelectElement>('select[aria-label="语音整理"]');
			assert.ok(visualSelect, "应渲染「图示」下拉框");
			assert.ok(tidySelect, "应渲染「语音整理」下拉框");
			const visualSelectedText = [...visualSelect.options].find((o) => o.value === visualSelect.value)?.textContent ?? "";
			const tidySelectedText = [...tidySelect.options].find((o) => o.value === tidySelect.value)?.textContent ?? "";
			assert.equal(visualSelectedText, "Antigravity · gemini-helium-low");
			assert.equal(tidySelectedText, "Antigravity · gemini-helium-low");
			assert.doesNotMatch(visualSelect.textContent ?? "", /不可用/);
		} finally {
			await env.cleanup();
		}
	});
});

describe("ZX-M75 #2: 顶部总览加载态防闪现「未配置」与底部本地语音接管说明", () => {
	it("EffectiveModelsOverview 首屏等待接口返回时显示中性加载态，不闪现「未配置」", async () => {
		let resolvePending!: () => void;
		const gate = new Promise<void>((resolve) => {
			resolvePending = resolve;
		});
		const env = setupDom(async (input) => {
			await gate;
			const url = String(input);
			if (url === "/api/models") {
				return Response.json({
					slots: { strong: { model: { provider: "antigravity", id: "gemini-4-neon" }, thinkingLevel: "high" } },
					defaults: null,
					models: [],
					providers: [],
					rolePins: {},
				});
			}
			if (url === "/api/model-services") {
				return Response.json({ providers: [{ id: "antigravity", name: "Antigravity" }], defaults: {} });
			}
			if (url === "/api/speech/health") return Response.json({ ok: true });
			if (url === "/api/speech/setup") return Response.json({ installed: true, running: true, engines: ["sensevoice"] });
			return Response.json({});
		});
		try {
			await act(async () => {
				env.root.render(withZh(createElement(EffectiveModelsOverview)));
			});
			const loadingEl = env.dom.document.querySelector('[data-testid="effective-models-loading"]');
			assert.ok(loadingEl, "加载完成前应显示中性加载态");
			assert.match(loadingEl.textContent ?? "", /正在读取当前配置/);
			assert.doesNotMatch(env.dom.document.body.textContent ?? "", /未配置|未启用本地识别/);

			await act(async () => {
				resolvePending();
				await Promise.resolve();
			});
			assert.equal(env.dom.document.querySelector('[data-testid="effective-models-loading"]'), null);
			assert.match(env.dom.document.body.textContent ?? "", /gemini-4-neon/);
			assert.match(env.dom.document.body.textContent ?? "", /SenseVoice 运行中/);
		} finally {
			await env.cleanup();
		}
	});

	it("KeysSection 在本地 SenseVoice 运行时于语音输入区显式标出本地已接管，不再与总览冲突", async () => {
		const env = setupDom(async (input) => {
			const url = String(input);
			if (url === "/api/keys") return Response.json({ keys: [], providers: [] });
			if (url === "/api/speech/health") return Response.json({ ok: true });
			if (url === "/api/speech/setup") return Response.json({ installed: true, running: true, engines: ["sensevoice"] });
			if (url === "/api/model-services") return Response.json({ providers: [], defaults: {}, available: [], addable: [] });
			if (url === "/api/models") return Response.json({ slots: {}, defaults: null, models: [], providers: [], rolePins: {} });
			if (url === "/api/settings") return Response.json({ settings: { version: 1 } });
			if (url === "/api/illustrate/config") return Response.json({});
			if (url === "/api/subscriptions") return Response.json({ providers: [] });
			if (url === "/api/claude-code") return Response.json({ installed: false });
			if (url === "/api/antigravity") return Response.json({ installed: false });
			return Response.json({});
		});
		try {
			await act(async () => {
				env.root.render(
					withZh(
						createElement(InteractionLayersProvider, {
							children: createElement(KeysSection),
						}),
					),
				);
			});
			const notice = env.dom.document.querySelector('[data-testid="dictation-local-speech-status"]');
			assert.ok(notice, "本地语音服务健康时应显示 SenseVoice 已启用说明");
			assert.match(notice.textContent ?? "", /当前已启用本地语音识别（SenseVoice）/);
			assert.match(notice.textContent ?? "", /仅需云端备选时再填写 Deepgram API 密钥/);
		} finally {
			await env.cleanup();
		}
	});
});

describe("ZX-M75 #3: 音频漫步 Edge 音色全中文化且零重名", () => {
	it("所有中文 Edge 音色均具备清晰互不重名的中文标签，无 Edge · Xiaoxiao 或英文技术名", () => {
		const allEdge = edgeVoices();
		const zhVoices = allEdge.filter((v) => v.lang.some((l) => /^(zh|yue)/i.test(l)));
		assert.ok(zhVoices.length >= 5, "应包含全部中文与粤语 Edge 音色");

		const descriptors: WalkVoiceDescriptor[] = allEdge.map((v) => ({
			id: v.id,
			engine: v.engine,
			lang: v.lang,
			description: v.description,
		}));

		const zhLabels = zhVoices.map((v) => formatWalkVoiceLabel(v.id, descriptors, "zh-CN"));
		const uniqueZhLabels = new Set(zhLabels);
		assert.equal(uniqueZhLabels.size, zhLabels.length, `中文 Edge 音色不能重名: ${zhLabels.join(", ")}`);

		for (const label of zhLabels) {
			assert.match(label, /[\u4e00-\u9fff]/, `音色名应为中文: ${label}`);
			assert.doesNotMatch(label, /Edge\s*·|Neural|Xiaoxiao|Yunxi|HsiaoChen|YunJhe/i, `不得残留英文技术名: ${label}`);
		}

		assert.equal(formatWalkVoiceLabel("edge:zh-CN-XiaoxiaoMultilingualNeural", descriptors, "zh-CN"), "晓晓 · 多语（云端女声）");
		assert.equal(formatWalkVoiceLabel("edge:zh-CN-XiaoxiaoNeural", descriptors, "zh-CN"), "晓晓 · 标准（云端女声）");
		assert.equal(formatWalkVoiceLabel("edge:zh-CN-YunxiNeural", descriptors, "zh-CN"), "云希（云端男声）");
		assert.equal(formatWalkVoiceLabel("edge:zh-TW-HsiaoChenNeural", descriptors, "zh-CN"), "晓臻（台湾女声）");
		assert.equal(formatWalkVoiceLabel("edge:zh-TW-YunJheNeural", descriptors, "zh-CN"), "云哲（台湾男声）");
		assert.notEqual(
			edgeVoiceLabel("edge:zh-CN-XiaoxiaoMultilingualNeural", "zh-CN"),
			edgeVoiceLabel("edge:zh-CN-XiaoxiaoNeural", "zh-CN"),
		);

		// All Edge voices in edgeVoices() should also have unique Chinese descriptions
		const allDescriptions = allEdge.map((v) => v.description);
		assert.equal(new Set(allDescriptions).size, allDescriptions.length, "全部 Edge 音色描述不能重复");
	});
});

describe("ZX-M75 #4: 长历史会话底栏加载期间防闪现 — ▾", () => {
	it("resolveProvisionalModelDisplay 优先从历史记录或默认配置回填，已解析后自动让位", () => {
		const assistantMsg: LhMessage & AssistantMessage = {
			id: "m-last",
			role: "assistant",
			api: "antigravity-cli",
			provider: "antigravity",
			model: "gemini-4-neon",
			stopReason: "stop",
			timestamp: 1,
			content: [{ type: "text", text: "ok" }],
			usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};
		const catalog = {
			models: [],
			providers: [],
			defaults: null,
			rolePins: {},
			slots: {
				strong: { model: { provider: "antigravity", id: "gemini-4-neon" }, thinkingLevel: "high" as const },
				cheap: null,
				vision: null,
			},
		} as unknown as ModelCatalogResponse;
		const zhT = createT("zh-CN");

		// 1. Long history session: uses transcript's last assistant model immediately
		const fromTranscript = resolveProvisionalModelDisplay({
			selectedModel: undefined,
			configured: true,
			nativeMessages: [assistantMsg],
			catalog,
			locale: "zh-CN",
			thinkingLabelFor: (lvl) => zhT(`settings.thinking.${lvl}` as Parameters<typeof zhT>[0]),
		});
		assert.deepEqual(fromTranscript, {
			modelLabel: "gemini-4-neon",
			thinkingLabel: "高",
			source: "transcript",
		});

		// 2. Empty session with loaded catalog: falls back to strong slot
		const fromDefault = resolveProvisionalModelDisplay({
			selectedModel: undefined,
			configured: true,
			nativeMessages: [],
			catalog,
			locale: "zh-CN",
			thinkingLabelFor: (lvl) => zhT(`settings.thinking.${lvl}` as Parameters<typeof zhT>[0]),
		});
		assert.deepEqual(fromDefault, {
			modelLabel: "gemini-4-neon",
			thinkingLabel: "高",
			source: "default",
		});

		// 3. Cold load before catalog arrives: gentle loading placeholder instead of "—"
		const loading = resolveProvisionalModelDisplay({
			selectedModel: undefined,
			configured: true,
			nativeMessages: [],
			catalog: undefined,
			locale: "zh-CN",
		});
		assert.deepEqual(loading, {
			modelLabel: "读取模型…",
			source: "loading",
		});

		// 4. Once ModelControl resolves selectedModel, provisional overlay disappears
		const resolved = resolveProvisionalModelDisplay({
			selectedModel: "antigravity:gemini-4-neon",
			configured: true,
			nativeMessages: [assistantMsg],
			catalog,
			locale: "zh-CN",
		});
		assert.equal(resolved, null);
	});
});

describe("ZX-M75 #5: 三处剩余英文文案中文化", () => {
	it("后台任务英文报错映射为直白中文，并在抽屉中正确渲染", () => {
		assert.equal(
			localizeActivityError("the researcher produced no text", "zh-CN"),
			"检索助手未返回有效内容，可重试",
		);
		assert.equal(
			localizeActivityError("Research failed: the researcher produced no text", "zh-CN"),
			"检索助手未返回有效内容，可重试",
		);
		assert.equal(
			localizeActivityError("visual build failed", "zh-CN"),
			"图示绘制失败，可重试",
		);
		assert.equal(
			localizeActivityError("the researcher produced no text", "en"),
			"the researcher produced no text",
		);

		const html = renderToStaticMarkup(
			withZh(
				createElement(ActivitySection, {
					defaultOpen: true,
					feed: {
						jobs: [],
						extractions: [],
						failures: [
							{
								id: "job-1",
								title: "文献调研",
								error: "the researcher produced no text",
								at: "2026-12-27T01:00:00Z",
								openHref: "/chat/c1",
							},
						],
					},
				}),
			),
		);
		assert.match(html, /检索助手未返回有效内容，可重试/);
		assert.doesNotMatch(html, /the researcher produced no text/i);
	});

	it("lib/i18n/graph.ts 中文字典与 WorkerResultDetails 默认中文标签一致", () => {
		assert.equal(zhGraph["graph.extract.files"], "提炼知识点…");
		assert.equal(zhGraph["graph.view.brief"], "查看摘要");
		assert.equal(zhGraph["graph.hide.brief"], "收起摘要");

		const zhHtml = renderToStaticMarkup(
			withZh(
				createElement(WorkerResultDetails, {
					heading: "资料研究 完成",
					children: "正文内容",
				}),
			),
		);
		assert.match(zhHtml, /查看摘要/);
		assert.match(zhHtml, /收起摘要/);
		assert.doesNotMatch(zhHtml, /view brief|hide brief/i);

		const enHtml = renderToStaticMarkup(
			createElement(WorkerResultDetails, {
				heading: "Research complete",
				children: "Body",
			}),
		);
		assert.match(enHtml, /view brief/);
		assert.match(enHtml, /hide brief/);
	});
});
