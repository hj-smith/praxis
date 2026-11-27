import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { parseHTML } from "linkedom";
import { GraphTimeline, type GraphTimelineProps } from "../components/graph-timeline.tsx";
import { I18nProvider, type Locale } from "../lib/i18n/index.ts";
import { graphHistoryRecordText } from "../components/graph-history-copy.ts";
import type { GraphHistoryEvent, GraphHistoryPayload } from "../src/core/graph-history.ts";

const START = Date.parse("2026-01-01T00:00:00.000Z");
const END = START + 100_000;
const event = (id: string, kind: GraphHistoryEvent["kind"], at: number, extra: Partial<GraphHistoryEvent> = {}): GraphHistoryEvent => ({
	id, kind, at, title: `${kind} ${id}`, nodeIds: [], chainIds: [], ...extra,
});
const recorded: GraphHistoryPayload = { events: [
	event("later", "review", START + 90_000, { nodeIds: ["review-only"] }),
	event("merge-b", "extraction", START + 50_000, { nodeIds: ["n1", "n2"], chainIds: ["c1"], detail: "Recorded merge; teaching order unknown." }),
	event("first", "session", START + 10_000, { chatId: "chat-1" }),
	event("merge-a", "extraction", START + 50_000, { nodeIds: ["n1"], chainIds: ["c1", "c2"] }),
	event("file", "source", START + 20_000, { nodeIds: ["source-only"] }),
], limitations: ["Historical removals are unavailable."] };

let dispose: (() => Promise<void>) | undefined;
afterEach(async () => { await dispose?.(); dispose = undefined; });

async function fixture(options: Partial<GraphTimelineProps> & { locale?: Locale } = {}) {
	const { document: doc, window: win } = parseHTML("<html><body><div id='root'></div></body></html>");
	let active: Element = doc.body;
	Object.defineProperty(doc, "activeElement", { configurable: true, get: () => active });
	Object.assign(doc, { oninput: null });
	win.HTMLElement.prototype.focus = function () { active = this; };
	// linkedom dispatches clicks but does not perform the browser's native summary toggle.
	const nativeClick = win.HTMLElement.prototype.click;
	win.HTMLElement.prototype.click = function () {
		const details = this.tagName === "SUMMARY" && this.parentElement?.tagName === "DETAILS" ? this.parentElement : null;
		const wasOpen = details?.hasAttribute("open");
		nativeClick.call(this);
		if (details && details.hasAttribute("open") === wasOpen) details.toggleAttribute("open");
	};
	let frameId = 0;
	const frames = new Map<number, FrameRequestCallback>();
	const previousGlobals = new Map<string, PropertyDescriptor | undefined>();
	for (const [name, value] of Object.entries({
		window: win, document: doc, Node: win.Node, Element: win.Element, HTMLElement: win.HTMLElement,
		HTMLInputElement: win.HTMLInputElement, Event: win.Event, IS_REACT_ACT_ENVIRONMENT: true,
		requestAnimationFrame: (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId; },
		cancelAnimationFrame: (id: number) => frames.delete(id),
	})) {
		previousGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
	}
	const { createRoot } = await import("react-dom/client");
	const host = doc.getElementById("root")!;
	const root = createRoot(host);
	const changes: number[] = [];
	const selections: GraphHistoryEvent[] = [];
	let props: GraphTimelineProps = { start: START, end: END, value: END, history: recorded, ...options, onChange: (at) => {
		changes.push(at); props.value = at; draw(); options.onChange?.(at);
	}, onSelectEvent: (item) => { selections.push(item); options.onSelectEvent?.(item); } };
	function draw() { root.render(<I18nProvider initialLocale={options.locale ?? "en"}><GraphTimeline {...props} /></I18nProvider>); }
	await act(async () => { draw(); });
	dispose = async () => {
		await act(async () => { root.unmount(); });
		assert.equal(frames.size, 0, "playback frames cleaned up on unmount");
		for (const [name, descriptor] of previousGlobals) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete (globalThis as Record<string, unknown>)[name];
		}
	};
	const button = (label: string) => {
		const found = [...host.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.getAttribute("aria-label") === label || item.textContent?.trim() === label);
		assert.ok(found, `button exists: ${label}`); return found;
	};
	const click = async (element: HTMLElement) => { await act(async () => { element.click(); }); };
	return {
		doc, win, host, changes, selections, frames, button, click,
		get value() { return props.value; },
		rows: () => [...host.querySelectorAll<HTMLButtonElement>("button[data-history-event]")],
		slider: () => host.querySelector<HTMLInputElement>('input[type="range"]')!,
		// The trigger opens the slim strip; its list button opens the full event panel.
		async open() {
			await click(host.querySelector<HTMLButtonElement>('[data-testid="terrain-timeline-toggle"]')!);
			const list = host.querySelector<HTMLButtonElement>('[data-testid="timeline-transport-open"]');
			if (list) await click(list);
		},
		async key(element: Element, key: string) { const input = Object.assign(new win.Event("keydown", { bubbles: true, cancelable: true }), { key }); await act(async () => { element.dispatchEvent(input); }); return input; },
		async setSlider(value: string) {
			const slider = this.slider();
			Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(slider, value);
			await act(async () => { slider.dispatchEvent(new win.Event("input", { bubbles: true })); });
		},
		async openDetails(testId: string) {
			const details = host.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;
			assert.ok(details, `details exists: ${testId}`);
			await click(details.querySelector<HTMLElement>("summary")!);
			assert.ok(details.hasAttribute("open"), "native details toggle exposes its controls");
		},
		async setField(bound: "from" | "to", value: string) {
			assert.ok(host.querySelector('[data-testid="timeline-range-options"]')!.hasAttribute("open"), "open the interval chooser before editing dates");
			const field = host.querySelectorAll<HTMLInputElement>('input[type="datetime-local"]')[bound === "from" ? 0 : 1]!;
			Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(field, value);
			await act(async () => { field.dispatchEvent(new win.Event("input", { bubbles: true })); });
		},
		async submit() { await act(async () => { host.querySelector("form")!.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true })); }); },
		async frame(at: number) { const entries = [...frames.entries()]; frames.clear(); await act(async () => { for (const [, callback] of entries) callback(at); }); },
		async rerender(update: Partial<GraphTimelineProps>) { props = { ...props, ...update }; await act(async () => { draw(); }); },
	};
}

function localInput(at: number): string {
	const d = new Date(at); const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

test("starts as the existing compact anchored control; opening shows chronological real events and caveats", async () => {
	const f = await fixture();
	assert.equal(f.host.querySelector("section"), null);
	assert.match(f.host.textContent!, /Knowledge timeline/);
	assert.match(f.host.querySelector("button")!.className, /lh-button h-9/);
	await f.open();
	assert.deepEqual(f.rows().map((row) => row.getAttribute("data-history-event")), ["first", "file", "merge-a", "merge-b", "later"]);
	assert.equal(f.host.querySelector('[data-testid="timeline-range-options"]')!.hasAttribute("open"), false);
	assert.equal(f.host.querySelector('[data-testid="timeline-record-notes"]')!.hasAttribute("open"), false);
	assert.equal(f.host.querySelectorAll("ol, form")[0]!.tagName, "OL", "event browsing precedes optional exact dates");
	assert.match(f.host.querySelector('[data-history-event="file"]')!.textContent!, /Current links: 1 node/);
	assert.match(f.host.querySelector('[data-history-event="merge-a"]')!.textContent!, /This record: 1 node/);
	await f.openDetails("timeline-record-notes");
	assert.match(f.host.textContent!, /not when it was taught or learned/);
	assert.match(f.host.textContent!, /Unknown teaching order and past graph states are not inferred or invented/);
	assert.match(f.host.textContent!, /Historical removals are unavailable/);
	assert.equal(graphHistoryRecordText("Recorded session creation.", "zh-CN"), "记录的会话创建时间。");
	assert.equal(graphHistoryRecordText("2 proposition record(s), 0 chain assertion(s) at the recorded merge time. The raw record has incomplete source provenance; its merge cannot be attributed to one source.", "zh-CN"), "在记录的合并时间写入 2 条命题记录、0 条推理链断言。 此原始记录的来源信息不完整，无法将合并归于单一来源。");
	assert.equal(graphHistoryRecordText("Unfamiliar factual note.", "zh-CN"), "Unfamiliar factual note.");
	assert.equal(f.doc.activeElement, f.button("Close knowledge timeline"));
	assert.match(f.host.querySelector("section")!.className, /min\(60dvh,34rem\)/);
});

test("selection preserves a tied event's exact epoch and passes the original event", async () => {
	const f = await fixture(); await f.open();
	await f.click(f.host.querySelector<HTMLButtonElement>('[data-history-event="merge-b"]')!);
	assert.deepEqual(f.changes, [START + 50_000]);
	assert.equal(f.selections[0], recorded.events[1]);
	const transport = f.host.querySelector('[data-testid="terrain-timeline-transport"]')!;
	assert.ok(transport, "selection reveals the graph and compact controls");
	assert.equal(transport.querySelector("time")!.getAttribute("datetime") ?? transport.querySelector("time")!.getAttribute("dateTime"), new Date(START + 50_000).toISOString());
	// The strip reads like a clock (date and minute); the exact instant stays in datetime and the tooltip.
	assert.match(transport.querySelector("time")!.getAttribute("title")!, /:50/, "the selected seconds are in the tooltip");
	assert.ok(transport.querySelector('[data-testid="timeline-transport-open"]'));
	assert.equal(f.doc.activeElement, transport, "keyboard focus follows the compact controls");
	assert.equal(f.host.querySelector('[data-testid="terrain-timeline"]'), null);
	await f.click(f.button("Open event list"));
	assert.equal(f.host.querySelector('[data-history-event="merge-b"]')!.getAttribute("aria-pressed"), "true");
	assert.equal(f.host.querySelector('[data-history-event="merge-a"]')!.getAttribute("aria-pressed"), "false");
	assert.match(f.host.textContent!, /Recorded merge; teaching order unknown/);
});

test("kind filters affect only the chronological event list, not graph time or interval counts", async () => {
	const f = await fixture(); await f.open();
	const extractionFilter = [...f.host.querySelectorAll<HTMLButtonElement>("fieldset button")].find((item) => item.textContent?.startsWith("Extractions"))!;
	await f.click(extractionFilter);
	assert.deepEqual(f.rows().map((row) => row.getAttribute("data-history-event")), ["merge-a", "merge-b"]);
	assert.deepEqual(f.changes, []);
	assert.match(f.host.textContent!, /Event list filters \(do not filter the graph\)/);
	assert.match(f.host.querySelector('[data-testid="timeline-interval-summary"]')!.textContent!, /5 events.*2 nodes, 2 chains/);
	assert.equal(extractionFilter.getAttribute("aria-pressed"), "true");
});

test("axis spacing uses elapsed epochs, preserves coincident instants, and zoom clamps to real bounds", async () => {
	const f = await fixture(); await f.open();
	const positions = () => [...f.host.querySelectorAll<HTMLElement>("[data-event-at]")].map((mark) => mark.style.left);
	assert.deepEqual(positions(), ["10%", "20%", "50%", "50%", "90%"]);
	await f.click(f.button("Zoom in on time"));
	assert.equal(Number(f.slider().getAttribute("min")), START + 50_000);
	assert.equal(Number(f.slider().getAttribute("max")), END);
	assert.equal(f.value, END);
	await f.click(f.button("Zoom out on time"));
	assert.equal(Number(f.slider().getAttribute("min")), START);
	assert.equal(Number(f.slider().getAttribute("max")), END);
});

test("picked real interval compares only its recorded extraction ids, deduplicates, and returns to present", async () => {
	const f = await fixture(); await f.open();
	await f.openDetails("timeline-range-options");
	await f.setField("from", localInput(START + 20_000));
	await f.setField("to", localInput(START + 50_000));
	await f.submit();
	assert.equal(f.host.querySelector('[role="alert"]'), null);
	assert.deepEqual(f.rows().map((row) => row.getAttribute("data-history-event")), ["file", "merge-a", "merge-b"]);
	assert.equal(Number(f.slider().getAttribute("min")), START + 20_000);
	assert.equal(Number(f.slider().getAttribute("max")), START + 50_000);
	assert.match(f.host.querySelector('[data-testid="timeline-interval-summary"]')!.textContent!, /3 events.*2 nodes, 2 chains/);
	assert.equal(f.value, START + 50_000);
	await f.click(f.button("Return to present"));
	assert.equal(f.value, END);
	assert.equal(Number(f.slider().getAttribute("min")), START);
	assert.equal(Number(f.slider().getAttribute("max")), END);
});

test("transport reopens with the chosen interval, filter, and selected event intact", async () => {
	const f = await fixture(); await f.open();
	await f.openDetails("timeline-range-options");
	await f.setField("from", localInput(START + 20_000));
	await f.setField("to", localInput(START + 50_000));
	await f.submit();
	const extractionFilter = [...f.host.querySelectorAll<HTMLButtonElement>("fieldset button")].find((item) => item.textContent?.startsWith("Extractions"))!;
	await f.click(extractionFilter);
	await f.click(f.host.querySelector<HTMLButtonElement>('[data-history-event="merge-b"]')!);
	assert.equal(f.value, START + 50_000);
	assert.equal(f.selections.at(-1), recorded.events[1]);
	assert.ok(f.host.querySelector('[data-testid="terrain-timeline-transport"]'));
	await f.click(f.button("Open event list"));
	assert.deepEqual(f.rows().map((row) => row.getAttribute("data-history-event")), ["merge-a", "merge-b"]);
	assert.equal(f.host.querySelector('[data-history-event="merge-b"]')!.getAttribute("aria-pressed"), "true");
	assert.equal(Number(f.slider().getAttribute("min")), START + 20_000);
	assert.equal(Number(f.slider().getAttribute("max")), START + 50_000);
	const restoredFilter = [...f.host.querySelectorAll<HTMLButtonElement>("fieldset button")].find((item) => item.textContent?.startsWith("Extractions"))!;
	assert.equal(restoredFilter.getAttribute("aria-pressed"), "true");
});

test("finishing a slider pointer drag enters transport and keeps the real cursor time", async () => {
	const f = await fixture(); await f.open();
	const slider = f.slider();
	await act(async () => { slider.dispatchEvent(Object.assign(new f.win.Event("pointerdown", { bubbles: true }), { pointerId: 1 })); });
	await f.setSlider(String(START + 30_000));
	assert.ok(f.host.querySelector('[data-testid="terrain-timeline"]'), "the panel remains open while dragging");
	await act(async () => { slider.dispatchEvent(Object.assign(new f.win.Event("pointerup", { bubbles: true }), { pointerId: 1 })); });
	const transport = f.host.querySelector('[data-testid="terrain-timeline-transport"]')!;
	assert.ok(transport);
	assert.equal(f.value, START + 30_000);
	assert.equal(transport.querySelector("time")!.getAttribute("datetime") ?? transport.querySelector("time")!.getAttribute("dateTime"), new Date(START + 30_000).toISOString());
	assert.match(transport.className, /\bh-11\b/);
	await f.click(f.button("Open event list"));
	assert.equal(Number(f.slider().getAttribute("min")), START);
	assert.equal(Number(f.slider().getAttribute("max")), END);
	assert.equal(f.value, START + 30_000);
});

test("invalid interval remains editable, explains recovery, and emits no invented time", async () => {
	const f = await fixture(); await f.open();
	await f.openDetails("timeline-range-options");
	await f.setField("from", localInput(START + 80_000));
	await f.setField("to", localInput(START + 20_000));
	await f.submit();
	assert.match(f.host.querySelector('[role="alert"]')!.textContent!, /end on or after the start/);
	assert.equal(Number(f.slider().getAttribute("min")), START);
	assert.equal(Number(f.slider().getAttribute("max")), END);
	assert.deepEqual(f.changes, []);
});

test("keyboard traverses actual event instants, supports interval bounds and closes with focus restored", async () => {
	const f = await fixture(); await f.open();
	await f.setSlider(String(START + 30_000)); assert.equal(f.value, START + 30_000);
	await f.key(f.slider(), "Home"); assert.equal(f.value, START);
	await f.key(f.slider(), "ArrowRight"); assert.equal(f.value, START + 10_000);
	const transport = f.host.querySelector('[data-testid="terrain-timeline-transport"]')!;
	assert.ok(transport, "event navigation switches to transport");
	await f.key(transport, "ArrowRight"); assert.equal(f.value, START + 20_000);
	await f.key(transport, "ArrowLeft"); assert.equal(f.value, START + 10_000);
	await f.key(transport, "End"); assert.equal(f.value, END);
	await f.key(f.button("Close knowledge timeline"), "Escape");
	assert.equal(f.host.querySelector("section"), null);
	assert.equal(f.doc.activeElement, f.host.querySelector('[data-testid="terrain-timeline-toggle"]'));
});

test("playback emits real epoch values, pause cancels frames, and closing stops playback", async () => {
	const f = await fixture(); await f.open();
	const beganAt = performance.now();
	await f.click(f.button("Play selected interval"));
	assert.equal(f.value, START);
	assert.ok(f.host.querySelector('[data-testid="terrain-timeline-transport"]'), "starting playback exposes the graph");
	assert.equal(f.frames.size, 1);
	await f.frame(beganAt + 6_000);
	assert.ok(f.value > START + 45_000 && f.value < START + 55_000);
	assert.ok(Number.isInteger(f.value));
	await f.click(f.button("Pause playback"));
	assert.equal(f.frames.size, 0);
	await f.click(f.button("Play selected interval"));
	assert.equal(f.frames.size, 1);
	await f.click(f.button("Close knowledge timeline"));
	assert.equal(f.frames.size, 0);
});

test("empty, invalid and single-instant histories never produce synthetic milestones or invalid dates", async () => {
	const f = await fixture({ history: { events: [], limitations: [] } }); await f.open();
	assert.match(f.host.textContent!, /Unknown history is never filled in/);
	assert.ok(f.button("Play selected interval").disabled);
	assert.equal(f.rows().length, 0);
	await f.rerender({ start: NaN, end: NaN, history: { events: [event("bad", "extraction", NaN)], limitations: [] } });
	assert.match(f.host.textContent!, /valid time range is unavailable/);
	assert.equal(f.host.querySelector("input[type='range']"), null);
	await f.rerender({ start: START, end: START, value: START, history: { events: [event("one", "extraction", START)], limitations: [] } });
	assert.ok(f.slider().disabled);
	assert.equal(f.host.querySelector<HTMLElement>("[data-event-at]")!.style.left, "50%");
	await f.click(f.rows()[0]!);
	assert.equal(f.value, START);
});

test("Chinese copy and semantic theme tokens remain available without central i18n edits", async () => {
	const f = await fixture({ locale: "zh-CN" });
	assert.match(f.host.textContent!, /知识时间轴/);
	await f.open();
	assert.match(f.host.querySelector('[data-testid="timeline-range-options"] summary')!.textContent!, /选择时间范围/);
	assert.equal(f.host.querySelector('[data-testid="timeline-record-notes"]')!.hasAttribute("open"), false);
	assert.match(f.host.querySelector('[data-history-event="file"]')!.textContent!, /当前关联：1 个节点/);
	assert.match(f.host.querySelector('[data-history-event="merge-a"]')!.textContent!, /本次记录涉及：1 个节点/);
	await f.openDetails("timeline-record-notes");
	assert.match(f.host.textContent!, /知识提炼时间是写入图谱的时间，不是讲课时间或学会的时间/);
	assert.match(f.host.textContent!, /事件列表筛选（不筛选图谱）/);
	assert.ok(f.button("收起知识时间轴"));
	assert.match(f.host.querySelector("section")!.className, /bg-card\/95/);
	assert.match(f.host.innerHTML, /text-foreground/);
	assert.doesNotMatch(f.host.innerHTML, /#[0-9a-f]{6}/i);
});
