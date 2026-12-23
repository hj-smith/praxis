import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
const prevWin = Object.getOwnPropertyDescriptor(globalThis, "window");
if (!globalThis.document) {
	const bootDom = parseHTML("<!doctype html><html><body></body></html>");
	Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: bootDom.document });
	if (!globalThis.window) Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: bootDom.window });
}
const { ReviewButton, ReviewGroups, reviewHint, reviewSessionBody, reviewLessonBody, startReviewGroup } = await import("../components/review-button.tsx");
const { ReviewRound } = await import("../components/companion/review-round.tsx");
const { mountPluginChrome } = await import("./helpers/plugin-chrome.tsx");
if (prevDoc) Object.defineProperty(globalThis, "document", prevDoc);
else Reflect.deleteProperty(globalThis, "document");
if (prevWin) Object.defineProperty(globalThis, "window", prevWin);
else Reflect.deleteProperty(globalThis, "window");
import type { CompanionItem } from "../src/core/companion-review.ts";
import { createT, I18nProvider } from "../lib/i18n/index.ts";
import type { ReviewItem, ReviewSnapshot } from "../src/core/index.ts";

const item: ReviewItem = {
	id: "n1", name: "Counting", statement: "Number + measure word + noun.",
	state: "new", due: "2026-11-08T12:00:00Z", reps: 0, lapses: 0, stability: 0,
};
const groups: ReviewSnapshot["groups"] = [
	{ key: "knowledge", due: 0, picks: [] },
	{ key: "lang:zh-CN", language: { target: "zh-CN", native: "en" }, due: 1, picks: [item] },
	{ key: "lang:es", language: { target: "es", native: "en" }, due: 2, picks: [{ ...item, id: "n2" }] },
];

const snapshot = (overrides: Partial<ReviewSnapshot> = {}): ReviewSnapshot => ({
	dueLog: [], now: "2026-11-09T12:00:00Z", groups: [], dueReviews: [], dueNew: [],
	newBacklog: 0, sessionPicks: [], scheduled: [], events: [], needsTeaching: [], overconfident: [], confusionPairs: [],
	stats: { onTimeReviews: 0, scheduledReviews: 0, dailyNewLimit: 20, scheduled: 0, reviewedToday: 0, newStartedToday: 0, totalReviews: 0 },
	...overrides,
});

const savedStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
beforeEach(() => {
	const values = new Map<string, string>();
	Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => { values.set(key, value); },
		removeItem: (key: string) => { values.delete(key); },
	} });
});
afterEach(() => {
	if (savedStorage) Object.defineProperty(globalThis, "sessionStorage", savedStorage);
	else Reflect.deleteProperty(globalThis, "sessionStorage");
});

it("renders a knowledge group and each language by its self-name with the group due count", () => {
	const html = renderToStaticMarkup(<ReviewGroups groups={groups} busy={false} onSelect={() => {}} />);
	const { document } = parseHTML(html);
	assert.equal(document.querySelectorAll("button").length, 3);
	assert.match(document.querySelector('[data-review-group="knowledge"]')!.textContent!, /Knowledge/);
	assert.ok(document.querySelector('[data-review-group="knowledge"]')!.hasAttribute("disabled"));
	assert.match(document.querySelector('[data-review-group="lang:zh-CN"]')!.textContent!, /中文1 due/);
	assert.match(document.querySelector('[data-review-group="lang:es"]')!.textContent!, /Español2 due/);
});

it("disables every group while opening a review", () => {
	const html = renderToStaticMarkup(<ReviewGroups groups={groups} busy onSelect={() => {}} />);
	const { document } = parseHTML(html);
	for (const button of document.querySelectorAll("button")) assert.ok(button.hasAttribute("disabled"));
});

it("localizes review group labels and keeps language self-names", () => {
	const html = renderToStaticMarkup(<I18nProvider initialLocale="zh-CN">
		<ReviewGroups groups={groups} busy={false} onSelect={() => {}} />
	</I18nProvider>);
	assert.match(html, /知识/);
	assert.match(html, /1 项到期/);
	assert.match(html, /Español/);
});

it("asks the server to open only the selected language group", async () => {
	let request: unknown;
	const fetchLike = (async (url, init) => {
		assert.equal(url, "/api/review");
		assert.equal(init!.method, "POST");
		request = JSON.parse(String(init!.body));
		return Response.json({ id: "c_review_language" });
	}) as typeof fetch;
	assert.equal(await startReviewGroup(groups[1]!, fetchLike), "/chat/c_review_language");
	assert.deepEqual(request, { groupKey: "lang:zh-CN", locale: "en" });
	assert.deepEqual(reviewSessionBody(groups[1]!).language, { target: "zh-CN", native: "en" });
});

it("knowledge review omits language and uses the interface locale for its opening prompt", () => {
	const knowledge = { key: "knowledge", due: 1, picks: [item] };
	const body = reviewSessionBody(knowledge, createT("zh-CN"), "zh-CN");
	assert.equal("language" in body, false);
	assert.match(body.title, /复习/);
});

it("passes cue, slip and confusable-pair routing into the actual session opening", () => {
	const a: ReviewItem = { ...item, id: "a", lastMissClass: "discrimination", routing: "discrimination", confusionWith: ["b"] };
	const b: ReviewItem = { ...item, id: "b", lastMissClass: "cue", routing: "recall", confusionWith: ["a"] };
	const c: ReviewItem = { ...item, id: "c", lastMissClass: "careless", routing: "execution" };
	const body = reviewSessionBody({ key: "knowledge", due: 3, picks: [a, b, c] });
	assert.match(body.title, /fewer cues.*b/);
	assert.match(body.title, /Execution practice.*c/);
	assert.equal(body.title.match(/Confusable pair/g)!.length, 1);
	assert.match(body.title, /a \/ b/);
});

it("a structural repair starts teaching with the exact proposition and language context", () => {
	const language = { target: "es", native: "en" };
	const body = reviewLessonBody({ ...item, language }, createT("zh-CN"));
	assert.equal("kind" in body, false);
	assert.deepEqual(body.language, language);
	assert.deepEqual(body.graphContext.propositions, [{ id: item.id, name: item.name, statement: item.statement }]);
	assert.match(body.title, /短课|简短|短小|针对|小课/);
});

it("still asks for discrimination when the historical partner was not recorded", () => {
	const body = reviewSessionBody({ key: "knowledge", due: 1, picks: [
		{ ...item, routing: "discrimination", confusionWith: [] },
	] });
	assert.match(body.title, /Discrimination practice: n1/);
	assert.match(body.title, /without inventing/);
});

it("explains when newly learned content will first appear", () => {
	assert.match(reviewHint(snapshot()), /after a day/);
	assert.match(reviewHint(snapshot(), createT("zh-CN"), "zh-CN"), /一天后/);
});

it("shows the next scheduled review time when nothing is due", () => {
	const next = snapshot({ scheduled: [{ ...item, due: "2026-11-10T12:00:00Z" }],
		stats: { onTimeReviews: 0, scheduledReviews: 0, dailyNewLimit: 20, scheduled: 1, reviewedToday: 0, newStartedToday: 0, totalReviews: 0 } });
	assert.match(reviewHint(next, createT("en"), "en"), /11\/10\/2026/);
});

function reviewMedia() {
	const prevResizeObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
	Object.assign(globalThis, {
		matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
		ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
	});
	return () => {
		Reflect.deleteProperty(globalThis, "matchMedia");
		if (prevResizeObserver) Object.defineProperty(globalThis, "ResizeObserver", prevResizeObserver);
		else Reflect.deleteProperty(globalThis, "ResizeObserver");
	};
}

it("opens the zero-wait quick review surface from the sidebar primary button even with zero due items", async () => {
	const next = { ...item, due: "2026-11-10T12:00:00Z" };
	const view = snapshot({ groups: [{ key: "knowledge", picks: [], due: 0 }], scheduled: [next],
		stats: { ...snapshot().stats, scheduled: 1 } });
	let posted = 0;
	const fixture = await mountPluginChrome({ activate() {} }, <ReviewButton />, {
		prepareDom: reviewMedia,
		fetch: async (url, init) => {
			assert.equal(url, "/api/review");
			if (init?.method === "POST") posted++;
			return Response.json(view);
		},
	});
	try {
		const trigger = fixture.document.querySelector<HTMLButtonElement>('[data-testid="start-review"]')!;
		assert.equal(trigger.disabled, false);
		assert.equal(fixture.document.querySelector('[data-testid="review-due-count"]'), null);
		await fixture.click(trigger);
		assert.equal(posted, 0);
	} finally { await fixture.close(); }
});

const question: CompanionItem = { item_id: "item", prop_ids: ["n1"], facet: "recall", prompt_spoken: "Recall?", prompt_text: "Recall?", expected: "Answer", rubric: [], hints: { R1: "one", R2: "two", R3: "three" }, confusion_with: [], due: item.due, retrievability: null };

it("shows why active lessons were skipped and fetches their questions when asked to review anyway", async () => {
	const requests: boolean[] = [];
	const fixture = await mountPluginChrome({ activate() {} }, <I18nProvider initialLocale="zh-CN"><ReviewRound /></I18nProvider>, {
		prepareDom: reviewMedia,
		fetch: async (url, init) => {
			if (url === "/api/review") return Response.json(snapshot());
			assert.equal(url, "/api/review/queue");
			const { exclude_active_lessons } = JSON.parse(String(init!.body));
			requests.push(exclude_active_lessons);
			return Response.json(requests.length === 1
				? { data: { queue_token: "empty", items: [], excluded_active_count: 16 } }
				: { data: { queue_token: "override", items: [question] } });
		},
	});
	try {
		const button = (label: string) => [...fixture.document.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === label);
		await fixture.click(button("开始一轮 · 10 分钟")!);
		assert.match(fixture.document.querySelector('[role="status"]')?.textContent ?? "", /16 道到期题都来自你正在上的课/);
		await fixture.click(button("照样复习")!);
		assert.deepEqual(requests, [true, false]);
		assert.match(fixture.document.body.textContent!, /Recall\?/);
		assert.equal(button("照样复习"), undefined);
	} finally { await fixture.close(); }
});

for (const status of ["preparing", "ready"] as const) {
	it(`keeps ${status} deep-practice review accessible via the dropdown while primary button routes to quick review`, async () => {
		let posted = 0;
		const view = snapshot({ groups, prepared: { id: "c_prepared", groupKey: "lang:es", status } } as Partial<ReviewSnapshot>);
		const fixture = await mountPluginChrome({ activate() {} }, <ReviewButton />, {
			prepareDom: reviewMedia,
			fetch: async (url, init) => {
				assert.equal(url, "/api/review");
				if (init?.method === "POST") posted++;
				return Response.json(view);
			},
		});
		try {
			const trigger = fixture.document.querySelector<HTMLButtonElement>('[data-testid="start-review"]')!;
			await fixture.click(trigger);
			assert.equal(posted, 0);
			assert.equal(trigger.disabled, false);
		} finally { await fixture.close(); }
	});
}

it("routes dropdown group clicks to quick review and keeps dialogue practice as a bottom fallback", async () => {
	const pushed: string[] = [];
	let postBody: unknown = null;
	const router = { bfcacheId: "fixture", back() {}, forward() {}, refresh() {}, hmrRefresh() {}, push(href: string) { pushed.push(href); }, replace() {}, async prefetch() {} };
	const view = snapshot({ groups });
	const fixture = await mountPluginChrome({ activate() {} }, <I18nProvider initialLocale="zh-CN">
		<AppRouterContext.Provider value={router}><ReviewButton /></AppRouterContext.Provider>
	</I18nProvider>, {
		prepareDom: reviewMedia,
		fetch: async (url, init) => {
			assert.equal(url, "/api/review");
			if (init?.method === "POST") {
				postBody = JSON.parse(String(init.body));
				return Response.json({ id: "c_dialogue" });
			}
			return Response.json(view);
		},
	});
	try {
		const chevron = fixture.document.querySelector<HTMLButtonElement>(`button[aria-label="${createT("zh-CN")("lang.review.choose")}"]`)!;
		await fixture.click(chevron);
		const bodyText = fixture.document.body.textContent ?? "";
		assert.match(bodyText, /按分组轻复习（3–5 分钟短卡）/);
		assert.doesNotMatch(bodyText, /深度专项演练（原对话练习）/);

		const groupButton = fixture.document.querySelector<HTMLButtonElement>('[data-review-group="lang:zh-CN"]')!;
		await fixture.click(groupButton);
		assert.deepEqual(pushed, ["/review?budget=5&groupKey=lang%3Azh-CN"]);
		assert.equal(postBody, null);
		assert.equal(fixture.document.querySelector('[data-testid="review-groups"]'), null);

		await fixture.click(chevron);
		const fallback = fixture.document.querySelector<HTMLButtonElement>('[data-testid="review-dialogue-fallback"]')!;
		assert.match(fallback.textContent ?? "", /改用对话式专项演练/);
		await fixture.click(fallback);
		assert.deepEqual(postBody, { groupKey: "lang:zh-CN", locale: "zh-CN" });
		assert.deepEqual(pushed, ["/review?budget=5&groupKey=lang%3Azh-CN", "/chat/c_dialogue"]);
	} finally { await fixture.close(); }
});

it("starts another round with an unsaved question and PATCHes a saved grade and miss reason", async () => {
	let rounds = 0, recorded = 0, eventId = "";
	const fixture = await mountPluginChrome({ activate() {} }, <ReviewRound onRecorded={() => { recorded++; }} />, {
		prepareDom: reviewMedia,
		fetch: async (url, init) => {
			if (url === "/api/review") return Response.json(snapshot());
			if (url === "/api/review/queue") return Response.json({ data: { queue_token: `round-${++rounds}`, items: [question] } });
			const body = JSON.parse(String(init!.body));
			if (url === "/api/review/events") {
				assert.equal(init!.method, "POST");
				assert.equal(body.queue_token, "round-2");
				eventId = body.event_id;
				return Response.json({ data: { routing: "recall", next_due: "2026-11-10T12:00:00Z" } });
			}
			assert.equal(url, `/api/review/companion/events/${eventId}`);
			assert.equal(init!.method, "PATCH");
			assert.deepEqual(body, { grade: "good", miss_class: "cue" });
			return Response.json({ data: { routing: "recall", next_due: "2026-11-11T12:00:00Z" } });
		},
	});
	try {
		const button = (label: string) => [...fixture.document.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === label)!;
		const start = button("Start a round · 10 minutes");
		await fixture.click(start);
		assert.match(fixture.document.body.textContent!, /Recall\?/);
		assert.equal(start.disabled, false);
		await fixture.click(start);
		assert.equal(rounds, 2);
		await fixture.click(button("I don’t know"));
		await fixture.click(button("Confirm and record"));
		const grade = button("Remembered"), reason = fixture.document.querySelector<HTMLSelectElement>("select")!;
		assert.equal(grade.disabled, false);
		assert.equal(reason.disabled, false);
		await fixture.click(grade);
		await React.act(async () => {
			Object.defineProperty(reason, "value", { configurable: true, writable: true, value: "cue" });
			reason.dispatchEvent(new window.Event("change", { bubbles: true }));
		});
		await fixture.click(button("Save changes"));
		assert.equal(recorded, 2);
		assert.match(fixture.document.body.textContent!, /11\/11\/2026/);
	} finally { await fixture.close(); }
});

it("renders Markdown tables, emphasis, and LaTeX math in quick review prompts, hints, expected answers, and rubrics", async () => {
	const richQuestion: CompanionItem = {
		...question,
		prompt_text: [
			"将 **2.0 L** MMA 单体本体聚合。已知：",
			"",
			"| 量 | 数值 |",
			"|---|---|",
			"| MMA 摩尔质量 | $100\\ \\text{g/mol}$ |",
		].join("\n"),
		expected: "浓度约为 **$9.4\\ \\text{mol/L}$**。",
		rubric: ["写出 $c = \\rho / M$ 的换算"],
		hints: { R1: "先算 **质量** $m = \\rho V$。", R2: "two", R3: "three" },
	};
	const fixture = await mountPluginChrome({ activate() {} }, <I18nProvider initialLocale="zh-CN"><ReviewRound /></I18nProvider>, {
		prepareDom: reviewMedia,
		fetch: async (url) => {
			if (url === "/api/review") return Response.json(snapshot());
			assert.equal(url, "/api/review/queue");
			return Response.json({ data: { queue_token: "rich", items: [richQuestion] } });
		},
	});
	try {
		const button = (label: string) => [...fixture.document.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === label)!;
		await fixture.click(button("开始一轮 · 10 分钟"));
		const prompt = fixture.document.querySelector('[data-testid="review-prompt"]')!;
		assert.ok(prompt.querySelector("strong"), "prompt bold renders as <strong>");
		assert.ok(prompt.querySelector("table"), "prompt Markdown table renders as <table>");
		assert.ok(prompt.querySelector(".katex"), "prompt LaTeX renders with KaTeX");
		assert.doesNotMatch(prompt.textContent!, /\*\*2\.0 L\*\*|\|---\|---\||\\text\{g\/mol\}/);
		await fixture.click(button("给点提示"));
		const hint = fixture.document.querySelector('[data-testid="review-hint-1"]')!;
		assert.ok(hint.querySelector("strong") && hint.querySelector(".katex"), "hint renders Markdown and KaTeX");
		await fixture.click(button("不会"));
		const expected = fixture.document.querySelector('[data-testid="review-expected"]')!;
		assert.ok(expected.querySelector("strong") && expected.querySelector(".katex"), "expected answer and rubric render Markdown and KaTeX");
		assert.doesNotMatch(expected.textContent!, /\*\*\$9\.4|\\text\{mol\/L\}/);
	} finally { await fixture.close(); }
});
