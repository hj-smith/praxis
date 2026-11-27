import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import type { Root } from "react-dom/client";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { RecallContextCard } from "../components/recall-context-card.tsx";
import { RecallSuggestions } from "../components/recall-suggestions.tsx";
import { RecallReasons } from "../components/recall-result.tsx";
import { TodayPanel } from "../components/today-panel.tsx";
import { ServerEventsProvider, type NotifySource } from "../components/server-events.tsx";
import { readOpeningPromptEntry } from "../components/opening-prompt.ts";
import { I18nProvider, createT, type Locale } from "../lib/i18n";
import { en, zh } from "../lib/i18n/recall.ts";
import type { RecallResult } from "../src/core";

const { window, document } = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window,
	self: window,
	document,
	Element: window.Element,
	HTMLElement: window.HTMLElement,
	Event: window.Event,
});

const source: RecallResult = {
	kind: "source",
	id: "source-gel",
	title: "凝胶点与交联",
	snippet: "凝胶点是无限网络首次形成的时刻；交联继续进行时，材料的 Tg 还会变化。",
	location: { filePath: "G:\\学习资料\\epoxy notes.pdf", page: 12, heading: "固化 / 凝胶点" },
	score: 4.2,
	reasons: [{ code: "match", detail: "环氧树脂课" }],
};
const teaching: RecallResult = {
	kind: "teaching",
	id: "teaching-tg",
	title: "玻璃化转变",
	snippet: "Tg 不是凝胶点。",
	location: { chatId: "chat_epoxy", messageId: "msg_12" },
	score: 2.1,
	reasons: [{ code: "prerequisite", detail: "理解凝胶点前，先区分网络形成和链段运动。" }],
};

let roots: { root: Root; host: HTMLElement }[] = [];
const originalFetch = globalThis.fetch;
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
let pushes: string[];
let requests: Array<{ url: string; body: unknown }>;
let suggestions: RecallResult[];
let feedback: () => Promise<Response>;
let create: () => Promise<Response>;
let sourceEvents: Map<string, (data: string) => void>;
let router: AppRouterInstance;

function connect(): NotifySource {
	return {
		close() {},
		onOpen() {},
		onEvent(name, callback) { sourceEvents.set(name, callback); },
	};
}

function wrap(children: React.ReactNode, locale: Locale = "zh-CN") {
	return (
		<AppRouterContext.Provider value={router}>
			<ServerEventsProvider connect={connect}>
				<I18nProvider initialLocale={locale}>{children}</I18nProvider>
			</ServerEventsProvider>
		</AppRouterContext.Provider>
	);
}

async function mount(element: React.ReactElement, locale: Locale = "zh-CN") {
	const host = document.createElement("div") as unknown as HTMLElement;
	document.body.append(host);
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(host);
	roots.push({ root, host });
	await act(async () => { root.render(wrap(element, locale)); });
	return host;
}

async function click(host: HTMLElement, selector: string) {
	const button = host.querySelector<HTMLButtonElement>(selector);
	assert.ok(button, `Missing button: ${selector}`);
	await act(async () => { button.click(); });
}

beforeEach(() => {
	pushes = [];
	requests = [];
	suggestions = [source];
	feedback = async () => new Response(null, { status: 204 });
	create = async () => Response.json({ id: "chat_recall" });
	sourceEvents = new Map();
	router = {
		back() {}, forward() {}, refresh() {}, replace() {}, prefetch() {},
		push(href) { pushes.push(href); },
		bfcacheId: "recall-ui",
	};
	const storage = new Map<string, string>();
	Object.defineProperty(globalThis, "sessionStorage", {
		configurable: true,
		value: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => { storage.set(key, value); },
			removeItem: (key: string) => { storage.delete(key); },
		},
	});
	globalThis.fetch = async (input, init) => {
		const url = String(input);
		requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
		if (url === "/api/recall/suggestions") return Response.json(suggestions);
		if (url === "/api/recall/feedback") return feedback();
		if (url === "/api/chats" && init?.method === "POST") return create();
		if (url === "/api/chats") return Response.json({ chats: [] });
		if (url === "/api/review") return new Response(null, { status: 503 });
		throw new Error(`Unexpected request: ${url}`);
	};
});

afterEach(async () => {
	for (const { root, host } of roots) {
		await act(async () => { root.unmount(); });
		host.remove();
	}
	roots = [];
	globalThis.fetch = originalFetch;
	if (originalStorage) Object.defineProperty(globalThis, "sessionStorage", originalStorage);
	else Reflect.deleteProperty(globalThis, "sessionStorage");
});

describe("recall context", () => {
	it("identifies prerequisite hints while folded in both languages and preserves initial context titles", () => {
		for (const [locale, title] of [
			["zh-CN", "这些前置可能是原因"],
			["en", "These prerequisites may explain the difficulty"],
		] as const) {
			const prerequisite = renderToStaticMarkup(wrap(
				<RecallContextCard data={{ recallResults: [teaching], recallPhase: "prerequisite" }} />, locale,
			));
			assert.ok(prerequisite.includes(title));
			assert.match(prerequisite, /aria-expanded="false"/);
			assert.ok(!prerequisite.includes("recall-context-body"));
			for (const phase of ["prober", "teacher"]) {
				const initial = renderToStaticMarkup(wrap(
					<RecallContextCard data={{ recallResults: [source], recallPhase: phase }} />, locale,
				));
				assert.ok(initial.includes(createT(locale)("recall.context", { n: 1 })));
				assert.ok(!initial.includes(title));
			}
		}
	});

	it("starts folded, reports the exact count in Chinese and hides retrieved prose", () => {
		const html = renderToStaticMarkup(wrap(<RecallContextCard data={{ recallResults: [source, teaching] }} />));
		assert.match(html, /参考了你的 2 条旧知识和资料/);
		assert.match(html, /aria-expanded="false"/);
		assert.ok(!html.includes(source.snippet));
		assert.ok(!html.includes("recall-context-body"));
	});

	it("expands into snippets, reasons, file/page/heading and a precise past-message link", async () => {
		const host = await mount(<RecallContextCard data={{ recallResults: [source, teaching], recallTrigger: "handoff" }} />);
		await click(host, "button");
		assert.match(host.textContent!, /凝胶点是无限网络/);
		assert.match(host.textContent!, /第 12 页/);
		assert.match(host.textContent!, /固化 \/ 凝胶点/);
		assert.match(host.textContent!, /理解凝胶点前/);
		assert.equal(host.querySelector('[role="img"]')!.getAttribute("title"), "G:\\学习资料\\epoxy notes.pdf");
		assert.equal(host.querySelector("a")!.getAttribute("href"), "/chat/chat_epoxy#message-msg_12");
		assert.equal(host.querySelector("button")!.getAttribute("aria-expanded"), "true");
		const bodyId = host.querySelector("button")!.getAttribute("aria-controls");
		assert.equal(host.querySelector('[data-testid="recall-context-body"]')!.id, bodyId);
		await click(host, "button");
		assert.equal(host.querySelector('[data-testid="recall-context-body"]'), null);
	});

	it("renders all supported reason codes, including semantic, in both languages", () => {
		const result: RecallResult = {
			...source,
			reasons: (["match", "prerequisite", "consequence", "cooccur", "weak", "due", "semantic"] as const).map((code) => ({
				code, detail: `detail:${code}`,
			})),
		};
		for (const locale of ["en", "zh-CN"] as const) {
			const html = renderToStaticMarkup(wrap(<RecallReasons result={result} />, locale));
			const t = createT(locale);
			for (const reason of result.reasons) assert.ok(html.includes(t(`recall.reason.${reason.code}`)));
		}
	});

	it("handles a graph proposition without a location", async () => {
		const result: RecallResult = { ...source, kind: "proposition", location: undefined };
		const host = await mount(<RecallContextCard data={{ recallResults: [result] }} />);
		await click(host, "button");
		assert.match(host.textContent!, /知识图谱/);
	});
});

describe("home recall recommendations", () => {
	it("shows at most three rows with a specific localized reason and traceable source", async () => {
		suggestions = Array.from({ length: 4 }, (_, index) => ({ ...source, id: `source-${index}`, title: `新内容 ${index}` }));
		const host = await mount(<RecallSuggestions />);
		assert.equal(host.querySelectorAll("[data-recall-id]").length, 3);
		assert.match(host.textContent!, /你可能想学/);
		assert.match(host.textContent!, /和你最近的《环氧树脂课》有关。/);
		assert.match(host.textContent!, /第 12 页/);
		assert.equal(host.querySelectorAll('[aria-label^="不相关："]').length, 3);
	});

	it("integrates recommendations into Today without changing its start-lesson callback", async () => {
		let starts = 0;
		const host = await mount(<TodayPanel onStartLesson={() => { starts++; }} />);
		assert.ok(host.querySelector('[data-testid="today-panel"] [data-testid="recall-suggestions"]'));
		const button = Array.from(host.querySelectorAll("button"))
			.find((item) => item.textContent!.includes(createT("zh-CN")("shell.today.startLesson")));
		assert.ok(button);
		await act(async () => { button.click(); });
		assert.equal(starts, 1);
	});

	it("hides an empty recommendation section", async () => {
		suggestions = [];
		const host = await mount(<RecallSuggestions />);
		assert.equal(host.querySelector('[data-testid="recall-suggestions"]'), null);
	});

	it("removes a rejected row before feedback completes and posts only its id", async () => {
		let finish!: (response: Response) => void;
		feedback = () => new Promise<Response>((resolve) => { finish = resolve; });
		const host = await mount(<RecallSuggestions />);
		await click(host, '[aria-label^="不相关："]');
		assert.equal(host.querySelector("[data-recall-id]"), null);
		assert.deepEqual(requests.find((request) => request.url === "/api/recall/feedback")!.body, { id: source.id });
		await act(async () => { finish(new Response(null, { status: 204 })); });
	});

	it("does not resurrect rejected rows on a source refresh", async () => {
		const host = await mount(<RecallSuggestions />);
		await click(host, '[aria-label^="不相关："]');
		await act(async () => { sourceEvents.get("sources-changed")!("{}"); });
		assert.equal(host.querySelector("[data-recall-id]"), null);
	});

	it("restores a row and shows the feedback error when saving fails", async () => {
		feedback = async () => new Response(null, { status: 500 });
		const host = await mount(<RecallSuggestions />);
		await click(host, '[aria-label^="不相关："]');
		assert.ok(host.querySelector("[data-recall-id]"));
		assert.match(host.querySelector('[role="alert"]')!.textContent!, /反馈没保存成功/);
	});

	it("creates a lesson with title, original snippet, quoted path, page and heading, keeping them out of the URL", async () => {
		const host = await mount(<RecallSuggestions />);
		await click(host, '[data-recall-id] > button');
		assert.deepEqual(pushes, ["/chat/chat_recall"]);
		const body = requests.find((request) => request.url === "/api/chats")!.body as { title: string };
		assert.match(body.title, /帮我理解凝胶点与交联/);
		assert.ok(body.title.includes(source.snippet));
		assert.ok(body.title.includes('"G:\\学习资料\\epoxy notes.pdf"'));
		assert.ok(body.title.includes("第 12 页"));
		assert.ok(body.title.includes("固化 / 凝胶点"));
		assert.deepEqual(readOpeningPromptEntry("chat_recall"), { text: body.title, attempted: false });
	});

	it("reports a refused session creation without navigating", async () => {
		create = async () => new Response(null, { status: 503 });
		const host = await mount(<RecallSuggestions />);
		await click(host, '[data-recall-id] > button');
		assert.deepEqual(pushes, []);
		assert.match(host.querySelector('[role="alert"]')!.textContent!, /课程没打开/);
	});

	it("offers a retry after a failed suggestions request", async () => {
		globalThis.fetch = async () => new Response(null, { status: 500 });
		const host = await mount(<RecallSuggestions />, "en");
		assert.match(host.textContent!, /Couldn’t load suggestions/);
		globalThis.fetch = async () => Response.json([source]);
		await click(host, "button");
		assert.ok(host.querySelector("[data-recall-id]"));
		assert.match(host.textContent!, /Related to your recent lesson “环氧树脂课”/);
	});
});

it("keeps recall dictionaries aligned and interpolates the singular/plural context labels", () => {
	assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
	assert.ok(Object.keys(en).every((key) => key.startsWith("recall.")));
	assert.match(createT("en")("recall.context", { n: 1 }), /1 item from/);
	assert.match(createT("en")("recall.context", { n: 3 }), /3 items from/);
	assert.equal(createT("zh-CN")("recall.context", { n: 6 }), "参考了你的 6 条旧知识和资料");
});
