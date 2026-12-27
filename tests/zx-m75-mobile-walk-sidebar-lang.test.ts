import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import {
	defaultTargetLanguage,
	LanguagePicker,
	resolveInitialLanguageSelection,
} from "../components/language/language-picker.tsx";
import {
	PluginSidebarActions,
	shouldShowFallbackSidebarAction,
} from "../components/plugin-chrome.tsx";
import { AppShell, SidebarProvider } from "../components/sidebar.tsx";
import { AppearanceProvider } from "../components/settings/appearance.tsx";
import { I18nProvider } from "../lib/i18n/index.ts";
import { DEFAULT_THEME } from "../src/core/themes.ts";
import { mountPluginChrome, pluginInfo } from "./helpers/plugin-chrome.tsx";

const repoRoot = process.cwd();

describe("ZX-M75 #1: 手机端音频漫步（/walk）流式主滚动与底栏零重叠", () => {
	it("移动端不再使用单列双行固定高度 grid，改为单滚动区 + 独立底栏并在桌面端恢复双栏", () => {
		const source = readFileSync(join(repoRoot, "components/audio-walk-view.tsx"), "utf8");

		// 不再出现把主讲稿列和目录列压成两半固定高度的 grid-cols-1 陷阱
		assert.doesNotMatch(source, /grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-\[minmax\(0,1fr\)_24rem\]/);

		// 移动端外层是 flex-col，桌面端恢复双栏 grid
		assert.match(
			source,
			/className="flex min-h-0 flex-1 flex-col lg:grid lg:grid-cols-\[minmax\(0,1fr\)_24rem\] lg:grid-rows-\[minmax\(0,1fr\)_auto\]"/,
		);

		// 移动端讲稿区与对谈目录共享单一可滚动容器，桌面端通过 lg:contents 拆进左右两列
		assert.match(source, /className="min-h-0 flex-1 overflow-y-auto lg:contents"/);
		assert.match(source, /data-testid="walk-mobile-scroll"/);

		// 播放控制栏独立在主滚动容器之后且 shrink-0，避免压在音色下拉与讲稿正文之上
		const scrollPos = source.indexOf('data-testid="walk-mobile-scroll"');
		const routePos = source.indexOf('data-testid="walk-route-pane"');
		const transportPos = source.indexOf('data-testid="walk-transport-bar"');
		assert.ok(scrollPos > 0 && routePos > scrollPos && transportPos > routePos,
			"DOM 顺序应为：滚动容器（讲稿 + 目录）在前，独立底栏控制条在后");
		assert.match(
			source,
			/className="shrink-0 border-t border-border bg-background px-3 py-2\.5 sm:px-8 sm:py-3 lg:col-start-1 lg:row-start-2"/,
		);

		// 移动端对谈目录具备底部留白，无内部定高裁切，桌面端独立滚动
		assert.match(
			source,
			/className="border-t border-border bg-background px-4 py-5 pb-8 lg:col-start-2 lg:row-span-2 lg:min-h-0 lg:overflow-y-auto lg:border-t-0 lg:border-l lg:px-5 lg:py-6"/,
		);
	});
});

describe("ZX-M75 #2: 手机端侧栏展开后完整包含「闪卡」且排布整齐", () => {
	it("shouldShowFallbackSidebarAction 仅在插件加载空窗期兜底，激活后不重复，禁用/出错时尊重配置", () => {
		assert.equal(shouldShowFallbackSidebarAction({ loading: true, plugins: [] }, "flashcards"), true);
		assert.equal(shouldShowFallbackSidebarAction({ loading: false, plugins: [] }, "flashcards"), false);

		const loadingFlashcards = {
			info: pluginInfo("flashcards"),
			phase: "loading" as const,
			views: [],
			actions: [],
			placements: [],
			actionBusy: [],
			busy: false,
		};
		assert.equal(shouldShowFallbackSidebarAction({ loading: false, plugins: [loadingFlashcards] }, "flashcards"), true);

		const activeFlashcards = {
			...loadingFlashcards,
			phase: "active" as const,
			actions: [{ id: "open", name: "闪卡", run() {} }],
			placements: [{ id: "open-sidebar", actionId: "open", location: "sidebar" as const }],
		};
		assert.equal(shouldShowFallbackSidebarAction({ loading: false, plugins: [activeFlashcards] }, "flashcards"), false);

		const disabledFlashcards = {
			...loadingFlashcards,
			info: { ...pluginInfo("flashcards"), enabled: false },
			phase: "disabled" as const,
		};
		assert.equal(shouldShowFallbackSidebarAction({ loading: false, plugins: [disabledFlashcards] }, "flashcards"), false);

		const erroredFlashcards = {
			...loadingFlashcards,
			phase: "error" as const,
		};
		assert.equal(shouldShowFallbackSidebarAction({ loading: false, plugins: [erroredFlashcards] }, "flashcards"), false);
	});

	it("PluginSidebarActions 在移动端放宽高度避免 6 行 12 项被裁切，且保留桌面端契约", () => {
		const html = renderToStaticMarkup(
			React.createElement(
				PluginSidebarActions,
				null,
				React.createElement("button", { key: "a" }, "教学"),
				React.createElement("button", { key: "b" }, "练习"),
			),
		);
		assert.match(html, /max-h-\[13\.5rem\]/);
		assert.match(html, /max-sm:max-h-\[18rem\]/);
		assert.match(html, /overflow-y-auto/);
	});

	it("390px 手机端展开侧栏后同时包含「音频漫步 / 资料库 / 生词本 / 闪卡」且不重复", async (t) => {
		const savedGlobals = new Map(
			["localStorage", "matchMedia", "ResizeObserver"].map((key) => [
				key,
				Object.getOwnPropertyDescriptor(globalThis, key),
			]),
		);
		t.after(() => {
			for (const [key, descriptor] of savedGlobals) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		});
		Object.assign(globalThis, {
			matchMedia: (query: string) => ({
				matches: query.includes("640") || query.includes("639"),
				addEventListener() {},
				removeEventListener() {},
			}),
			ResizeObserver: class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		});

		const fixture = await mountPluginChrome(
			{
				activate(ctx) {
					ctx.registerView({ id: "library", name: "闪卡", mount() {} });
					ctx.registerAction({ id: "open", name: "闪卡", run() {} });
					ctx.placeAction({ id: "open-sidebar", actionId: "open", location: "sidebar" });
				},
			},
			React.createElement(I18nProvider, {
				initialLocale: "zh-CN",
				children: React.createElement(AppearanceProvider, {
					initialAppearance: undefined,
					initialTheme: DEFAULT_THEME,
					children: React.createElement(SidebarProvider, {
						children: React.createElement(AppShell, {
							children: React.createElement("main"),
						}),
					}),
				}),
			}),
			{
				pathname: "/",
				prepareDom(dom) {
					Object.defineProperty(dom.window, "innerWidth", { configurable: true, value: 390 });
					Object.defineProperty(dom.window, "location", { configurable: true, value: new URL("http://fixture/") });
					const storage = { getItem: () => null, setItem() {}, removeItem() {} };
					Object.defineProperty(dom.window, "localStorage", { configurable: true, value: storage });
					Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
				},
				fetch: async (input) => {
					const url = String(input);
					if (url.startsWith("/api/chats")) return Response.json({ chats: [] });
					if (url.startsWith("/api/review")) {
						return Response.json({
							now: "2026-12-27T00:00:00.000Z",
							groups: [],
							dueReviews: [],
							dueNew: [],
							newBacklog: 0,
							sessionPicks: [],
							scheduled: [],
							stats: { scheduled: 0 },
						});
					}
					return Response.json({});
				},
			},
		);

		try {
			const moreButton = fixture.document.querySelector<HTMLButtonElement>('nav[data-testid="mobile-bottom-nav"] button')!;
			assert.ok(moreButton, "手机底部导航应存在「更多」按钮");
			await fixture.click(moreButton);

			const actionsGrid = fixture.document.querySelector('[data-testid="sidebar-actions"]')!;
			assert.ok(actionsGrid, "侧栏顶部导航区应存在");
			const texts = Array.from(actionsGrid.children).map((el) => el.textContent?.trim() ?? "");
			assert.ok(texts.some((text) => text.includes("音频漫步")), "应包含音频漫步");
			assert.ok(texts.some((text) => text.includes("资料库")), "应包含资料库");
			assert.ok(texts.some((text) => text.includes("生词本")), "应包含生词本");

			const pluginButtons = actionsGrid.querySelectorAll('[data-plugin-action="fixture/open-sidebar"]');
			assert.equal(pluginButtons.length, 1, "手机端展开侧栏应包含已激活的插件导航项「闪卡」");
			assert.equal(pluginButtons[0]?.textContent?.trim(), "闪卡");
			assert.ok(actionsGrid.className.includes("max-sm:max-h-[18rem]"), "手机端高度应放宽以完整容纳 6 行入口");

			// 模拟真实 flashcards 插件激活：完成后应恰好渲染一个 flashcards/open-sidebar，不重复显示兜底链接
			await act(async () => {
				fixture.owner.manager.reconcile([pluginInfo("flashcards")]);
			});
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 20));
			});
			const flashcardButtons = actionsGrid.querySelectorAll('[data-plugin-action="flashcards/open-sidebar"]');
			assert.equal(flashcardButtons.length, 1, "flashcards 插件激活后应渲染恰好一个「闪卡」按钮");
			assert.equal(actionsGrid.querySelector('[data-testid="flashcards-entry"]'), null, "插件激活后不再显示重复兜底入口");
		} finally {
			await fixture.close();
		}
	});
});

describe("ZX-M75 #3: 语言学习页默认不再选「中文学中文」且遮严背景资料浮卡", () => {
	it("defaultTargetLanguage 总是返回与讲解语言不同的默认学习语言", () => {
		assert.equal(defaultTargetLanguage("zh-CN"), "en");
		assert.equal(defaultTargetLanguage("zh"), "en");
		assert.equal(defaultTargetLanguage("zh-TW"), "en");
		assert.equal(defaultTargetLanguage("en"), "zh-CN");
		assert.equal(defaultTargetLanguage("en-US"), "zh-CN");
		assert.equal(defaultTargetLanguage("ja"), "en");
	});

	it("resolveInitialLanguageSelection 在无历史记录或历史记录自撞时绝不出现同语种对", () => {
		// 简体中文界面首次打开：中文讲解 + 默认学英语
		assert.deepEqual(resolveInitialLanguageSelection(undefined, "zh-CN", "zh-CN"), {
			target: "en",
			native: "zh-CN",
		});

		// 历史记录被污染为「中文学中文」时自动纠正为「中文学英语」
		assert.deepEqual(
			resolveInitialLanguageSelection({ target: "zh-CN", native: "zh-CN" }, "zh-CN", "zh-CN"),
			{ target: "en", native: "zh-CN" },
		);
		assert.deepEqual(
			resolveInitialLanguageSelection({ target: "zh", native: "zh-CN" }, "zh-CN", "zh-CN"),
			{ target: "en", native: "zh-CN" },
		);

		// 正常外语偏好（如中文学日语）完整保留
		assert.deepEqual(
			resolveInitialLanguageSelection({ target: "ja", native: "zh-CN" }, "zh-CN", "zh-CN"),
			{ target: "ja", native: "zh-CN" },
		);

		// 英文界面首次打开或自撞：英文讲解 + 默认学非英文（zh-CN）
		assert.deepEqual(resolveInitialLanguageSelection(undefined, "en", "en-US"), {
			target: "zh-CN",
			native: "en",
		});
		assert.deepEqual(
			resolveInitialLanguageSelection({ target: "en", native: "en" }, "en", "en-US"),
			{ target: "zh-CN", native: "en" },
		);
	});

	it("LanguagePicker 打开时暴露开启态标记并渲染严实全屏遮罩，且 /chat/new 隐藏背景资料浮卡", () => {
		const html = renderToStaticMarkup(
			React.createElement(I18nProvider, {
				initialLocale: "zh-CN",
				children: React.createElement(LanguagePicker, {
					value: undefined,
					onChange: () => {},
					open: true,
					onOpenChange: () => {},
				}),
			}),
		);
		const { document } = parseHTML(html);
		const trigger = document.querySelector('[data-testid="language-picker"]');
		assert.equal(trigger?.getAttribute("data-language-picker-open"), "true");

		const pickerSource = readFileSync(join(repoRoot, "components/language/language-picker.tsx"), "utf8");
		assert.match(pickerSource, /data-testid="language-picker-backdrop"/);
		assert.match(pickerSource, /fixed inset-0 z-40 bg-background\/90 backdrop-blur-md/);

		const newPageSource = readFileSync(join(repoRoot, "app/chat/new/page.tsx"), "utf8");
		assert.match(newPageSource, /data-language-session=\{languageMode \? "true" : undefined\}/);
		assert.match(newPageSource, /\[data-testid=recent-imported-sources\]\]:hidden/);
		assert.match(newPageSource, /data-language-picker-open=true/);
	});
});
