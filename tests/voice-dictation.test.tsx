import React, { act } from "react";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { parseHTML } from "linkedom";
import { useDictation, type Dictation } from "../components/dictation";
import { FACTORY_SETTINGS } from "../src/core/index";

const globals = globalThis as Record<string, unknown>;
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => { await cleanup?.(); cleanup = undefined; });

async function fixture() {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	const state = { appends: [] as string[], requests: [] as string[], stopped: 0, captures: 0, language: "", delayedHealth: false };
	let releaseHealth!: () => void;
	class Recorder {
		static isTypeSupported = () => true;
		state = "inactive";
		mimeType = "audio/webm";
		ondataavailable: ((event: { data: Blob }) => void) | null = null;
		onstop: (() => void) | null = null;
		onerror: (() => void) | null = null;
		start() { this.state = "recording"; }
		stop() {
			this.state = "inactive";
			this.ondataavailable?.({ data: new Blob(["captured audio"], { type: this.mimeType }) });
			this.onstop?.();
		}
	}
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const [key, value] of Object.entries({
		React, window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement,
		IS_REACT_ACT_ENVIRONMENT: true, MediaRecorder: Recorder,
		navigator: { userAgent: "test", language: "en-US", mediaDevices: {
			getUserMedia: async () => {
				state.captures++;
				return { getTracks: () => [{ stop() { state.stopped++; } }] };
			},
		} },
		fetch: async (url: string, init?: RequestInit) => {
			state.requests.push(url);
			if (url === "/api/stt/token") return Response.json({ message: "no key" }, { status: 503 });
			if (url === "/api/settings") return Response.json({ settings: {
				...FACTORY_SETTINGS, dictation: { language: "en" },
			} });
			if (url === "/api/speech/health") {
				if (state.delayedHealth) await new Promise<void>((resolve) => { releaseHealth = resolve; });
				return Response.json({ ok: true });
			}
			assert.equal(url, "/api/speech/stt");
			const form = init!.body as FormData;
			state.language = form.get("lang") as string;
			assert.equal(await (form.get("audio") as File).text(), "captured audio");
			return Response.json({ text: "My spoken reasoning", lang: "en", words: [], durationMs: 1200 });
		},
	})) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	let dictation!: Dictation;
	function Harness() {
		dictation = useDictation({ append: (text) => state.appends.push(text) });
		return null;
	}
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(dom.document.getElementById("root")!);
	await act(async () => root.render(<Harness />));
	cleanup = async () => {
		await act(async () => root.unmount());
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete globals[key];
		}
	};
	return { state, get dictation() { return dictation; }, releaseHealth: () => releaseHealth() };
}

test("without a Deepgram key local dictation records, transcribes and finishes before submit", async () => {
	const f = await fixture();
	assert.equal(f.dictation.engine, "local");
	await act(async () => { f.dictation.toggle(); });
	assert.equal(f.dictation.phase, "recording");
	await act(async () => { await f.dictation.finish(); });
	assert.equal(f.dictation.phase, "idle");
	assert.deepEqual(f.state.appends, ["My spoken reasoning"]);
	assert.equal(f.state.language, "en");
	assert.equal(f.state.captures, 1);
});

test("cancel discards local audio and cancelling during health lookup never opens capture", async () => {
	const f = await fixture();
	await act(async () => { f.dictation.toggle(); });
	await act(async () => { f.dictation.cancel(); });
	assert.equal(f.dictation.phase, "idle");
	assert.deepEqual(f.state.appends, []);
	assert.ok(!f.state.requests.includes("/api/speech/stt"));
	f.state.delayedHealth = true;
	await act(async () => { f.dictation.toggle(); });
	await act(async () => { f.dictation.cancel(); f.releaseHealth(); });
	assert.equal(f.dictation.phase, "idle");
	assert.equal(f.state.captures, 1);
});
