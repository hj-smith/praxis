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
import { MinimalHome } from "../components/minimal-home.tsx";
import TodayPage from "../app/today/page.tsx";
import type { PlanItem } from "../src/core/daily-plan.ts";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { ServerEventsProvider, type NotifySource } from "../components/server-events.tsx";
import { readOpeningPromptEntry } from "../components/opening-prompt.ts";
import { I18nProvider, createT, type Locale } from "../lib/i18n";
import { en, zh } from "../lib/i18n/recall.ts";
import type { RecallResult } from "../src/core";

const { window, document } = parseHTML("<html><body></body></html>");
Object.defineProperty(document, "oninput", { value: null });
Object.assign(globalThis, {
	window,
	self: window,
	document,
	Element: window.Element,
	HTMLElement: window.HTMLElement,
	Event: window.Event,
	matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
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
				<I18nProvider initialLocale={locale}><InteractionLayersProvider>{children}</InteractionLayersProvider></I18nProvider>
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

describe("home and companion request errors", () => {
	it("shows reasons for all three failed home loads without inventing counts", async () => {
		const reasons: Record<string, string> = {
			"/api/graph": "图谱无法读取",
			"/api/graph/costs": "费用文件打不开",
			"/api/chats": "会话目录不可用",
		};
		globalThis.fetch = async input => Response.json({ error: reasons[String(input)] }, { status: 500 });
		const host = await mount(<MinimalHome />);
		const summary = host.querySelector('[data-testid="knowledge-summary"]')!;
		assert.equal(summary.querySelectorAll('[role="alert"]').length, 3);
		for (const reason of Object.values(reasons)) assert.ok(summary.textContent!.includes(`加载失败：${reason}`));
		assert.doesNotMatch(summary.textContent!, /0 个|0 节|0 条|0 份/);
	});

	it("keeps the previous review counts and session when a TodayPanel refresh fails", async () => {
		const fetch = globalThis.fetch;
		let broken = false;
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			if (url === "/api/review") {
				if (broken) throw new Error("network disconnected");
				return Response.json({ now: "2026-11-30T00:00:00Z", scheduled: [], stats: { scheduled: 1 }, dueReviews: [{ id: "1" }], dueNew: [], groups: [], sessionPicks: [] });
			}
			if (url === "/api/chats") return broken ? Response.json({ error: "chat store locked" }, { status: 503 })
				: Response.json({ chats: [{ id: "lesson", title: "继续我的课", kind: "teach", messageCount: 2 }] });
			return fetch(input, init);
		};
		const host = await mount(<TodayPanel />);
		assert.match(host.textContent!, /1 项到期复习/);
		assert.match(host.querySelector('[data-testid="today-continue"]')!.textContent!, /继续我的课/);
		broken = true;
		await act(async () => { sourceEvents.get("chats-changed")!("{}"); });
		assert.match(host.querySelector('[role="alert"]')!.textContent!, /刷新失败：network disconnected · chat store locked/);
		assert.match(host.textContent!, /1 项到期复习/);
		assert.match(host.querySelector('[data-testid="today-continue"]')!.textContent!, /继续我的课/);
		broken = false;
		await act(async () => { sourceEvents.get("chats-changed")!("{}"); });
		assert.equal(host.querySelector('[role="alert"]'), null);
	});

	it("shows original companion request and plan failures, and wires the plan editing controls", async t => {
		const plan = { date: "2026-11-30", status: "failed", error: "Error: inbox locked", items: [
			{ item_id: "teach:demo", title: "旧标题", reason: "", kind: "inbox_followup", order: 1, refs: {}, status: "open" },
		] as PlanItem[] };
		let organizationErrors: { embed: string; recall: string } | undefined = { embed: "connect ECONNREFUSED 127.0.0.1:11434", recall: "bad source index" };
		let failEdit = true;
		const requests: Record<string, unknown>[] = [];
		globalThis.fetch = async (input, init) => {
			switch (String(input)) {
				case "/api/plan?include_trashed=1": return Response.json({ data: { ...plan, organization_errors: organizationErrors } });
				case "/api/plan/wrapup": return Response.json({ data: { error: "wrapup reason" } }, { status: 500 });
				case "/api/review/weekly": return new Response("weekly reason", { status: 503 });
				case "/api/review": return Response.json({ stats: { scheduled: 0 }, scheduled: [], dueReviews: [], dueNew: [], groups: [], sessionPicks: [] });
				case "/api/language/notebook": return Response.json({ entries: [], dueToday: 0 });
				case "/api/plan/items": {
					const body = JSON.parse(String(init?.body));
					requests.push(body);
					const item = plan.items.find(i => i.item_id === body.item_id);
					switch (body.action) {
						case "create": plan.items.push({ ...plan.items[0]!, item_id: "manual:demo", title: body.title, order: 2, manual: true }); break;
						case "edit":
							if (failEdit) return Response.json({ error: "write reason" }, { status: 500 });
							item!.edited_title = body.title; break;
						case "trash": item!.trashedAt = "2026-11-30T00:00:00Z"; break;
						case "restore": delete item!.trashedAt; break;
						case "purge": plan.items = plan.items.filter(i => i !== item); break;
					}
					return Response.json({});
				}
				default: throw new Error(`Unexpected request: ${input}`);
			}
		};
		const confirm = t.mock.fn(() => true);
		const confirmDescriptor = Object.getOwnPropertyDescriptor(window, "confirm");
		Object.defineProperty(window, "confirm", { configurable: true, value: confirm });
		t.after(() => {
			if (confirmDescriptor) Object.defineProperty(window, "confirm", confirmDescriptor);
			else Reflect.deleteProperty(window, "confirm");
		});
		const host = await mount(<TodayPage />);
		const press = async (label: string, container = host) => {
			const button = [...container.querySelectorAll("button")].find(b => b.textContent === label);
			assert.ok(button, label);
			await act(async () => { button.click(); });
		};
		const save = async (value: string) => {
			const form = host.querySelector("form")!;
			const input = form.querySelector("input")!;
			input.setAttribute("type", "text");
			await act(async () => {
				Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
				input.dispatchEvent(new window.Event("input", { bubbles: true }));
			});
			await act(async () => { form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
		};
		assert.match(host.textContent!, /wrapup reason · weekly reason/);
		assert.match(host.textContent!, /计划失败：Error: inbox locked/);
		assert.match(host.textContent!, /整理时向量服务出错：connect ECONNREFUSED 127\.0\.0\.1:11434/);
		assert.match(host.textContent!, /召回出错：bad source index/);
		assert.match(host.querySelector("ol")!.textContent!, /旧标题/);
		organizationErrors = undefined;
		await press(createT("zh-CN")("companion.copy003"));
		assert.doesNotMatch(host.textContent!, /ECONNREFUSED|bad source index/);
		assert.match(host.querySelector("ol")!.textContent!, /旧标题/);
		await press("加一条");
		await save("读第 3 章");
		assert.deepEqual(requests.at(-1), { date: plan.date, action: "create", title: "读第 3 章" });
		assert.match(host.querySelector("ol")!.textContent!, /读第 3 章/);
		await press("改文字");
		await save("复习电化学");
		assert.match(host.textContent!, /write reason/);
		assert.match(host.querySelector("ol")!.textContent!, /旧标题/);
		failEdit = false;
		await save("复习电化学");
		assert.match(host.querySelector("ol")!.textContent!, /复习电化学/);
		await press("删除");
		assert.equal(confirm.mock.callCount(), 0);
		assert.doesNotMatch(host.querySelector("ol")!.textContent!, /复习电化学/);
		assert.equal(host.querySelector("summary")!.textContent, "已删除（1）");
		host.querySelector("details")!.setAttribute("open", "");
		await press("恢复");
		assert.match(host.querySelector("ol")!.textContent!, /复习电化学/);
		await press("删除");
		host.querySelector("details")!.setAttribute("open", "");
		await press("彻底删除");
		assert.equal(confirm.mock.callCount(), 1);
		assert.equal(host.querySelector("details"), null);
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
		feedback = async () => Response.json({ error: "写不了 recall-feedback.json：磁盘空间不足" }, { status: 500 });
		const host = await mount(<RecallSuggestions />);
		await click(host, '[aria-label^="不相关："]');
		assert.ok(host.querySelector("[data-recall-id]"));
		assert.equal(host.querySelector('[role="alert"]')!.textContent, "反馈没保存成功：写不了 recall-feedback.json：磁盘空间不足");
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
		create = async () => new Response("session store unavailable", { status: 503 });
		const host = await mount(<RecallSuggestions />);
		await click(host, '[data-recall-id] > button');
		assert.deepEqual(pushes, []);
		assert.ok(host.querySelector("[data-recall-id]"));
		assert.equal(host.querySelector('[role="alert"]')!.textContent, "课程没打开：session store unavailable");
	});

	it("offers a retry after a failed suggestions request", async () => {
		globalThis.fetch = async () => new Response(null, { status: 500 });
		const host = await mount(<RecallSuggestions />, "en");
		assert.equal(host.querySelector('[role="alert"]')!.textContent, "Couldn’t load suggestions: HTTP 500");
		globalThis.fetch = async () => Response.json([source]);
		await click(host, "button");
		assert.ok(host.querySelector("[data-recall-id]"));
		assert.equal(host.querySelector('[role="alert"]'), null);
		assert.match(host.textContent!, /Related to your recent lesson “环氧树脂课”/);
	});

	it("keeps loaded suggestions on refresh failure and clears the exact error after retry", async () => {
		const host = await mount(<RecallSuggestions />);
		const row = host.querySelector("[data-recall-id]");
		assert.ok(row);
		const reason = "读不了 sources.json：不是有效的 JSON";
		globalThis.fetch = async () => Response.json({ error: reason }, { status: 500 });
		await act(async () => { sourceEvents.get("sources-changed")!("{}"); });
		assert.equal(host.querySelector("[data-recall-id]"), row);
		assert.equal(host.querySelector('[role="alert"]')?.textContent, `推荐没加载出来：${reason}`);
		globalThis.fetch = async () => Response.json([{ ...source, title: "更新后的推荐" }]);
		await click(host, "button");
		assert.equal(host.querySelector('[role="alert"]'), null);
		assert.match(host.textContent!, /更新后的推荐/);
	});
});

it("keeps recall dictionaries aligned and interpolates the singular/plural context labels", () => {
	assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
	assert.ok(Object.keys(en).every((key) => key.startsWith("recall.")));
	assert.match(createT("en")("recall.context", { n: 1 }), /1 item from/);
	assert.match(createT("en")("recall.context", { n: 3 }), /3 items from/);
	assert.equal(createT("zh-CN")("recall.context", { n: 6 }), "参考了你的 6 条旧知识和资料");
});
