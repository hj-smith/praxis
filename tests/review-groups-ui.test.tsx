import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { ReviewGroups, reviewHint, reviewSessionBody, reviewLessonBody, startReviewGroup } from "../components/review-button.tsx";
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

it("posts only the chosen language group, preserving its explanation language", async () => {
	let request: unknown;
	const fetchLike = (async (_url, init) => {
		request = JSON.parse(String(init!.body));
		return Response.json({ id: "c_review_language" });
	}) as typeof fetch;
	assert.equal(await startReviewGroup(groups[1]!, fetchLike), "/chat/c_review_language");
	assert.deepEqual(request, {
		title: reviewSessionBody(groups[1]!).title,
		kind: "practice",
		language: { target: "zh-CN", native: "en" },
		graphContext: { propositions: [{ id: "n1", name: item.name, statement: item.statement }] },
	});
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
