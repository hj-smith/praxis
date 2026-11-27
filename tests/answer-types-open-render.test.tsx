import React, { act, useState } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { OpenAnswerInput } from "../components/answer-inputs/open";
import type { AnswerRequest, QuizToolInput } from "../src/core/question-core";

function question(answerType: "short_text" | "formula" | "code" | "sketch", extra: Partial<QuizToolInput> = {}): QuizToolInput {
	return { type: "check", nodeId: "node-1", question: "Show your work.", answerType, referenceAnswer: "Reference and grading criteria", explanation: "Explanation", ...extra };
}

function render(input: QuizToolInput, value: AnswerRequest = {}, disabled = false) {
	return renderToStaticMarkup(<OpenAnswerInput input={input} value={value} onChange={() => {}} disabled={disabled} idPrefix="open-test" />);
}

describe("open answer inputs render", () => {
	it("short_text restores multiline text with an associated label", () => {
		const html = render(question("short_text"), { text: "First line\nSecond line" });
		assert.match(html, /for="open-test-answer"/);
		assert.match(html, /<textarea[^>]*id="open-test-answer"/);
		assert.ok(html.includes("First line\nSecond line"));
		assert.ok(!html.includes("Reference and grading criteria"));
	});

	it("formula renders live KaTeX from bare and delimited LaTeX while retaining its raw input", () => {
		for (const text of ["\\frac{1}{2}", "$\\frac{1}{2}$", "$$\\frac{1}{2}$$", "\\(\\frac{1}{2}\\)", "\\[\\frac{1}{2}\\]"]) {
			const html = render(question("formula"), { text });
			assert.match(html, /class="katex"/);
			assert.ok(!html.includes("katex-error"));
			assert.ok(html.includes(text));
			assert.match(html, /aria-label="Formula preview"/);
		}
	});

	it("formula accepts plain text and shows incomplete LaTeX without crashing", () => {
		assert.match(render(question("formula"), { text: "x equals two" }), /class="katex"/);
		assert.match(render(question("formula"), { text: "\\frac{" }), /katex-error/);
		assert.match(render(question("formula")), /Your formula preview will appear here/);
	});

	it("code keeps indentation, tabs, blank lines and trailing spaces with a language label", () => {
		const text = "\n  def solve():\n\treturn 42  \n\n";
		const html = render(question("code", { language: "python" }), { text });
		assert.ok(html.includes(text));
		assert.match(html, /font-mono/);
		assert.match(html, /wrap="off"/);
		assert.match(html, /spellCheck="false"/);
		assert.match(html, /Language: python/);
		assert.match(render(question("code")), /Language: Plain text/);
	});

	it("sketch renders a responsive fixed-size canvas and non-submitting tools", () => {
		const html = render(question("sketch", { sketchBackground: "axes" }));
		assert.match(html, /<canvas[^>]*width="960" height="540"/);
		assert.match(html, /w-full touch-none/);
		for (const label of ["Pen", "Eraser", "Undo", "Clear"]) assert.ok(html.includes(`>${label}</button>`));
		assert.equal((html.match(/type="button"/g) ?? []).length, 4);
	});

	it("disabled state reaches each text input and every sketch tool", () => {
		for (const type of ["short_text", "formula", "code"] as const) assert.match(render(question(type), {}, true), /<textarea[^>]*disabled=""/);
		const html = render(question("sketch"), {}, true);
		assert.equal((html.match(/disabled=""/g) ?? []).length, 4);
		assert.match(html, /aria-disabled="true"/);
	});
});

// Linkedom supplies React's DOM; this small raster seam supplies the canvas
// operations used by the component. Tests exercise mounted pointer handlers,
// compositing, history and image recovery. PNG encoding itself stays native.
class RasterContext {
	pixels: Uint8ClampedArray = new Uint8ClampedArray(960 * 540 * 4);
	fillStyle = "#000000";
	strokeStyle = "#000000";
	lineWidth = 1;
	lineCap = "butt";
	lineJoin = "miter";
	globalCompositeOperation = "source-over";
	segments: number[][] = [];
	x = 0;
	y = 0;
	circle = [0, 0, 0];

	clearRect() { this.pixels.fill(0); }
	fillRect() { this.pixels.fill(255); }
	beginPath() { this.segments = []; }
	moveTo(x: number, y: number) { this.x = x; this.y = y; }
	lineTo(x: number, y: number) { this.segments.push([this.x, this.y, x, y]); this.x = x; this.y = y; }
	arc(x: number, y: number, radius: number) { this.circle = [x, y, radius]; }

	dot(x: number, y: number, radius: number, color: string) {
		const rgb = [1, 3, 5].map((offset) => Number.parseInt(color.slice(offset, offset + 2), 16));
		for (let row = Math.max(0, Math.floor(y - radius)); row <= Math.min(539, Math.ceil(y + radius)); row++) {
			for (let col = Math.max(0, Math.floor(x - radius)); col <= Math.min(959, Math.ceil(x + radius)); col++) {
				if ((col - x) ** 2 + (row - y) ** 2 > radius ** 2) continue;
				const offset = (row * 960 + col) * 4;
				this.pixels.set(this.globalCompositeOperation === "destination-out" ? [0, 0, 0, 0] : [...rgb, 255], offset);
			}
		}
	}

	fill() { this.dot(this.circle[0]!, this.circle[1]!, this.circle[2]!, this.fillStyle); }
	stroke() {
		for (const segment of this.segments) {
			const [x1, y1, x2, y2] = segment as [number, number, number, number];
			const steps = Math.max(1, Math.ceil(Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1))));
			for (let step = 0; step <= steps; step++) this.dot(x1 + (x2 - x1) * step / steps, y1 + (y2 - y1) * step / steps, this.lineWidth / 2, this.strokeStyle);
		}
	}
	drawImage(source: HTMLCanvasElement | RestoredImage) {
		const pixels = source instanceof RestoredImage ? source.pixels : source.getContext("2d")!.getImageData(0, 0, 960, 540).data;
		for (let offset = 0; offset < pixels.length; offset += 4) {
			if (pixels[offset + 3] !== 0) this.pixels.set(pixels.subarray(offset, offset + 4), offset);
		}
	}
	getImageData() { return { data: this.pixels.slice() }; }
}

const contexts = new WeakMap<HTMLCanvasElement, RasterContext>();
const snapshots = new Map<string, Uint8ClampedArray>();
let snapshotId = 0;
class RestoredImage {
	pixels: Uint8ClampedArray = new Uint8ClampedArray(0);
	onload: (() => void) | null = null;
	set src(url: string) {
		this.pixels = snapshots.get(url.slice("data:image/png;base64,".length))!;
		queueMicrotask(() => { this.onload?.(); });
	}
}

describe("mounted sketch canvas behavior", () => {
	const dom = parseHTML("<html><body></body></html>");
	const globals = globalThis as Record<string, unknown>;
	const previous = new Map<string, PropertyDescriptor | undefined>();
	let createRoot: typeof import("react-dom/client").createRoot;
	let root: Root;
	let host: HTMLDivElement;
	let response: AnswerRequest;
	let changes: AnswerRequest[];
	let replaceResponse: (response: AnswerRequest) => void;

	before(async () => {
		Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
		for (const [key, value] of Object.entries({ window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement, Image: RestoredImage, IS_REACT_ACT_ENVIRONMENT: true })) {
			previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
			Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
		}
		const prototype = dom.window.HTMLCanvasElement.prototype;
		Object.defineProperties(prototype, {
			getContext: { configurable: true, value(this: HTMLCanvasElement) { if (!contexts.has(this)) contexts.set(this, new RasterContext()); return contexts.get(this)!; } },
			toDataURL: { configurable: true, value(this: HTMLCanvasElement, type: string) {
				assert.equal(type, "image/png");
				const data = Buffer.from(`raster-${++snapshotId}`).toString("base64");
				snapshots.set(data, contexts.get(this)!.pixels.slice());
				return `data:image/png;base64,${data}`;
			} },
			getBoundingClientRect: { configurable: true, value: () => ({ left: 10, top: 20, width: 480, height: 270 }) },
			setPointerCapture: { configurable: true, value(this: HTMLCanvasElement, id: number) { this.dataset.pointer = String(id); } },
			hasPointerCapture: { configurable: true, value(this: HTMLCanvasElement, id: number) { return this.dataset.pointer === String(id); } },
			releasePointerCapture: { configurable: true, value(this: HTMLCanvasElement) { delete this.dataset.pointer; } },
		});
		({ createRoot } = await import("react-dom/client"));
	});

	after(() => {
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete globals[key];
		}
	});
	afterEach(async () => {
		await act(async () => { root.unmount(); });
		host.remove();
		snapshots.clear();
	});

	async function mount(input = question("sketch"), initial: AnswerRequest = {}, disabled = false) {
		response = initial;
		changes = [];
		host = document.createElement("div");
		document.body.append(host);
		root = createRoot(host);
		function Harness() {
			const [value, setValue] = useState(initial);
			replaceResponse = setValue;
			return <OpenAnswerInput input={input} value={value} onChange={(next) => { response = next; changes.push(next); setValue(next); }} disabled={disabled} idPrefix="mounted-open" />;
		}
		await act(async () => { root.render(<React.StrictMode><Harness /></React.StrictMode>); });
	}
	function canvas() { return host.querySelector<HTMLCanvasElement>("canvas")!; }
	function button(label: string) { return [...host.querySelectorAll("button")].find((node) => node.textContent === label)!; }
	async function click(label: string) { await act(async () => { button(label).click(); }); }
	async function pointer(type: string, x = 100, y = 100, fields: Record<string, unknown> = {}) {
		const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
		Object.assign(event, { pointerId: 1, isPrimary: true, button: 0, clientX: 10 + x / 2, clientY: 20 + y / 2 }, fields);
		await act(async () => { canvas().dispatchEvent(event); });
		return event;
	}
	async function stroke(x = 100, y = 100) { await pointer("pointerdown", x, y); await pointer("pointermove", x + 30, y); await pointer("pointerup", x + 30, y); }
	function pixel(data: Uint8ClampedArray, x: number, y: number) { return [...data.subarray((y * 960 + x) * 4, (y * 960 + x) * 4 + 4)]; }

	it("background alone emits no answer; responsive coordinates export ink and axes together", async () => {
		await mount(question("sketch", { sketchBackground: "axes" }), { thinking: "Keep this" });
		assert.equal(changes.length, 0);
		assert.equal(button("Clear").disabled, true);
		await stroke();
		assert.equal(changes.length, 1);
		assert.equal(response.thinking, "Keep this");
		assert.equal(response.sketch!.mimeType, "image/png");
		assert.equal(response.sketch!.width, 960);
		assert.equal(response.sketch!.height, 540);
		const pixels = snapshots.get(response.sketch!.data)!;
		assert.deepEqual(pixel(pixels, 115, 100), [23, 32, 51, 255]);
		assert.deepEqual(pixel(pixels, 480, 200), [100, 116, 139, 255]);
		assert.deepEqual(pixel(pixels, 60, 200), [226, 232, 240, 255]);
		await click("Undo");
		assert.equal(response.sketch, undefined);
		assert.equal(button("Undo").disabled, true);
	});

	it("eraser on empty grid is unanswered; erasing the last stroke clears readiness; undo restores ink", async () => {
		await mount(question("sketch", { sketchBackground: "grid" }));
		await click("Eraser");
		await stroke();
		assert.equal(response.sketch, undefined);
		await click("Pen");
		await stroke();
		assert.ok(response.sketch);
		await click("Eraser");
		await stroke();
		assert.equal(response.sketch, undefined);
		await click("Undo");
		assert.ok(response.sketch);
	});

	it("clear removes the image and undo restores it, then undoing every stroke returns to empty", async () => {
		await mount();
		await stroke();
		await click("Clear");
		assert.equal(response.sketch, undefined);
		assert.equal(button("Clear").disabled, true);
		await click("Undo");
		assert.ok(response.sketch);
		await click("Undo");
		assert.equal(response.sketch, undefined);
	});

	it("restores a saved image on remount, then supports erasing, undo and clear", async () => {
		await mount(question("sketch", { sketchBackground: "axes" }));
		await stroke();
		const saved = response;
		await act(async () => { root.unmount(); });
		host.remove();
		await mount(question("sketch", { sketchBackground: "axes" }), saved);
		assert.equal(changes.length, 0);
		assert.equal(button("Clear").disabled, false);
		assert.deepEqual(pixel(contexts.get(canvas())!.pixels, 115, 100), [23, 32, 51, 255]);
		await click("Eraser");
		await stroke();
		assert.equal(response.sketch, undefined);
		await click("Undo");
		assert.ok(response.sketch);
		await click("Clear");
		assert.equal(response.sketch, undefined);
		await click("Undo");
		assert.ok(response.sketch);
	});

	it("pointer cancellation commits the visible stroke, and unrelated or disabled pointers do not draw", async () => {
		await mount();
		await pointer("pointerdown", 100, 100, { isPrimary: false, pointerId: 2 });
		await pointer("pointerup", 100, 100, { pointerId: 2 });
		assert.equal(changes.length, 0);
		await pointer("pointerdown");
		await pointer("pointermove", 120, 100, { pointerId: 2 });
		await pointer("pointercancel");
		assert.ok(response.sketch);
		assert.deepEqual(pixel(snapshots.get(response.sketch!.data)!, 120, 100), [255, 255, 255, 255]);
		await act(async () => { root.unmount(); });
		host.remove();
		await mount(question("sketch"), {}, true);
		await stroke();
		assert.equal(changes.length, 0);
	});

	it("external draft replacement clears the canvas", async () => {
		await mount();
		await stroke();
		await act(async () => { replaceResponse({}); });
		assert.equal(button("Clear").disabled, true);
		assert.deepEqual(pixel(contexts.get(canvas())!.pixels, 115, 100), [255, 255, 255, 255]);
	});

	it("text changes preserve raw whitespace and other response fields; native Enter remains unhandled", async () => {
		for (const answerType of ["short_text", "formula", "code"] as const) {
			await mount(question(answerType), { text: "one\ntwo", thinking: "Keep this" });
			const textarea = host.querySelector("textarea")!;
			const text = "  x^2  \n\t + 1\n\n";
			await act(async () => {
				Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text);
				textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
			});
			assert.equal(response.text, text);
			assert.equal(response.thinking, "Keep this");
			assert.equal(changes.length, 1);
			if (answerType === "formula") assert.match(host.innerHTML, /class="katex"/);
			const event = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
			Object.assign(event, { key: "Enter", code: "Enter" });
			await act(async () => { textarea.dispatchEvent(event); });
			assert.equal(event.defaultPrevented, false);
			assert.equal(changes.length, 1);
			if (answerType !== "code") { await act(async () => { root.unmount(); }); host.remove(); }
		}
	});
});
