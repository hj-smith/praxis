import React, { act } from "react";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "../lib/i18n/provider";
import { SayBlock } from "../components/language/say-block";
import { LanguageProvider, languageForText } from "../components/language/language-context";
import { assessAudio, assessmentSummary, transcribeAudio } from "../components/speech/recognize";
import { parseSayBlock } from "../src/core/index";
import type { SpeechAssessment } from "../components/speech/types";

const globals = globalThis as Record<string, unknown>;
globals.React = React;
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => { await cleanup?.(); cleanup = undefined; });

test("say parser accepts readings, glosses, cast ids and full-width separators", () => {
	assert.deepEqual(parseSayBlock("@waiter\n你好｜Nǐ hǎo｜Hello\n再见"), {
		speaker: "waiter", lines: [{ text: "你好", reading: "Nǐ hǎo", gloss: "Hello" }, { text: "再见" }],
	});
});

test("say shows all three columns and shadowing; listen keeps all language content hidden", () => {
	const wrap = (mode: "say" | "listen") => renderToStaticMarkup(<I18nProvider initialLocale="zh-CN">
		<SayBlock mode={mode} source="你好 | Nǐ hǎo | Hello" />
	</I18nProvider>);
	const say = wrap("say");
	for (const text of ["你好", "Nǐ hǎo", "Hello", "跟读", "慢速播放"]) assert.ok(say.includes(text));
	const listen = wrap("listen");
	for (const text of ["你好", "Nǐ hǎo", "Hello", "跟读"]) assert.ok(!listen.includes(text));
	assert.match(listen, /显示文字/);
});

test("context-free script detection falls back to the interface language for ambiguous Latin text", () => {
	assert.equal(languageForText("你好", "en"), "zh-CN");
	assert.equal(languageForText("こんにちは", "en"), "ja");
	assert.equal(languageForText("Hello", "zh-CN"), "zh-CN");
});

test("speech requests preserve audio and expected text; summaries exclude aggregate scores", async () => {
	const previous = globalThis.fetch;
	const assessment: SpeechAssessment = {
		transcript: "Hello", overall: 99, scoringMode: "phoneme-gop", pronunciationScore: 90, textAgreement: 100,
		words: [{ w: "Hello", score: 60, phones: [] }], pitch: { learner: [], reference: [], similarity: 85 }, notes: [],
	};
	globalThis.fetch = async (url, init) => {
		const form = init!.body as FormData;
		assert.equal(form.get("lang"), "en");
		assert.equal(await (form.get("audio") as File).text(), "recording");
		if (url === "/api/speech/assess") {
			assert.equal(form.get("text"), "Hello");
			return Response.json(assessment);
		}
		return Response.json({ text: "Hello", lang: "en", words: [], durationMs: 100 });
	};
	try {
		const audio = new Blob(["recording"], { type: "audio/webm" });
		assert.equal((await transcribeAudio(audio, "en")).text, "Hello");
		assert.deepEqual(assessmentSummary(await assessAudio(audio, "Hello", "en")), {
			textAgreement: 100, weakWords: [{ word: "Hello", score: 60 }], pitchSimilarity: 85, scoringMode: "phoneme-gop",
		});
	} finally { globalThis.fetch = previous; }
});

test("local TTS failure shows an error without browser voice, and listen reveal is explicit", async () => {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	const utterances: Utterance[] = [];
	const calls: Array<{ text: string; lang: string; speed: number }> = [];
	let cancelled = 0;
	class Utterance {
		lang = ""; rate = 1;
		onend: (() => void) | null = null;
		onerror: (() => void) | null = null;
		constructor(readonly text: string) {}
	}
	const synth = { getVoices: () => [], speak: (value: Utterance) => utterances.push(value), cancel: () => { cancelled++; } };
	Object.assign(dom.window, { speechSynthesis: synth, SpeechSynthesisUtterance: Utterance });
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const [key, value] of Object.entries({
		window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement,
		navigator: { language: "en", userAgent: "test" }, IS_REACT_ACT_ENVIRONMENT: true,
		SpeechSynthesisUtterance: Utterance,
		fetch: async (_url: string, init: RequestInit) => {
			calls.push(JSON.parse(init.body as string));
			return new Response("offline", { status: 503 });
		},
	})) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	const { createRoot } = await import("react-dom/client");
	const host = dom.document.getElementById("root")!;
	const root = createRoot(host);
	cleanup = async () => {
		await act(async () => root.unmount());
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete globals[key];
		}
	};
	await act(async () => root.render(<I18nProvider initialLocale="en"><LanguageProvider value={{ target: "es", native: "en" }}>
		<SayBlock source={"Hola | o.la | Hello\nAdiós"} /><SayBlock source="Secret phrase" mode="listen" />
	</LanguageProvider></I18nProvider>));
	const rows = host.querySelectorAll('[data-testid="say-line"]');
	await act(async () => (rows[0]!.querySelector("button") as HTMLButtonElement).click());
	assert.match(host.textContent!, /Audio could not play/);
	assert.equal(calls[0]!.lang, "es");
	assert.equal(utterances.length, 0);
	await act(async () => (rows[1]!.querySelectorAll("button")[1] as HTMLButtonElement).click());
	assert.equal(cancelled, 0);
	assert.ok(calls.some((call) => call.text === "Adiós" && call.speed === 0.75));
	assert.equal(rows[0]!.querySelector("button")!.getAttribute("aria-pressed"), "false");
	assert.ok(!host.textContent!.includes("Secret phrase"));
	await act(async () => (rows[2]!.querySelectorAll("button")[2] as HTMLButtonElement).click());
	assert.ok(host.textContent!.includes("Secret phrase"));
});
