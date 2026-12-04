import React, { act, useState } from "react";
import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { I18nProvider } from "../lib/i18n";
import { LanguageProvider } from "../components/language/language-context";
import { MicrophoneInput } from "../components/speech/microphone-input";
import { SpokenAnswerInput } from "../components/answer-inputs/spoken";
import { QuestionDock } from "../components/question-dock";
import { AnsweredCard } from "../components/answered-card";
import {
	buildAnswer, type AnswerRequest, type QuestionAnswerData, type QuestionData, type QuizToolInput,
	type SpokenAnswer,
} from "../src/core";

(globalThis as Record<string, unknown>).React = React;

const input: QuizToolInput = {
	type: "check", nodeId: "counting", question: "Tell the waiter there are four of you.",
	answerType: "spoken", referenceAnswer: "Say there are four people with a measure word.",
	expected: "我们四位。", explanation: "位 counts people politely.",
};
const qd: QuestionData = {
	id: "spoken-1", kind: "quiz", question: input.question, mode: "text", answerType: "spoken",
	answerSpec: input, options: [], createdAt: "2026-11-09",
};
const assessment = {
	transcript: "我们四位。", overall: 43, scoringMode: "phoneme-gop", pronunciationScore: 42,
	textAgreement: 90,
	words: [{ w: "我们", score: 90, phones: [] }, { w: "四位", score: 38, phones: [] }],
	pitch: { learner: [], reference: [], similarity: 76 }, notes: [],
};

const analysis = {
	transcript: "我们四位。", lang: "zh", durationMs: 1500, reference: "transcript", scoringMode: "phoneme-gop",
	words: [{ w: "我们", start: 0, end: 0.4, prob: 0.9, score: 90, phones: [] }, { w: "四位。", start: 0.5, end: 1, prob: 0.3, score: null, phones: [] }],
	pronunciation: { score: 90, ratedWords: 1, weakWords: [], patterns: [{ phone: "s", heardAs: "ʂ", weak: 2, uses: 3, meanScore: 50, examples: ["四"] }] },
	clarity: { meanConfidence: 0.6, unclearWords: [{ w: "四位", prob: 0.3 }] },
	fluency: { rate: 120, rateUnit: "characters/min", syllablesPerSecond: 2, articulationSyllablesPerSecond: 2.5, speakingSeconds: 1, pauseRatio: 0.1,
		pauses: 1, longPauses: [{ after: "我们", before: "四位", seconds: 0.8, where: "mid-sentence" }], longestPauseSeconds: 0.8, meanRunWords: 1, fillers: ["嗯"], repeats: [] },
	intonation: { rangeSemitones: 3, flat: true, similarity: 70, learner: [[0, 200]], reference: [] },
	loudness: { spreadDb: 10, peakDbfs: -6, quiet: false, clipped: false },
	notes: [],
};

function context(children: React.ReactNode) {
	return <I18nProvider initialLocale="en"><LanguageProvider value={{ target: "zh-CN", native: "en" }}>
		{children}
	</LanguageProvider></I18nProvider>;
}

it("spoken dock preserves confidence and thinking; submit is outside the scrolling contents", () => {
	const html = renderToStaticMarkup(context(<QuestionDock toolName="quiz" toolCallId="spoken-1" input={input}
		expanded onExpand={() => {}} onSubmit={() => {}} dictationClaim={false} />));
	assert.match(html, /Speak your answer/);
	assert.match(html, /Type instead/);
	assert.match(html, /confidence-slider/);
	assert.match(html, /thinking-field/);
	assert.match(html, /Say your thinking/);
	assert.doesNotMatch(html, /Say there are four people/);
	const { document } = parseHTML(`<html><body>${html}</body></html>`);
	const scroll = document.querySelector("[data-dock-scroll-area]")!;
	assert.ok(scroll.querySelector('[data-testid="thinking-field"]'));
	assert.equal(scroll.querySelector('button[type="submit"]'), null);
	assert.ok(document.querySelector('[data-testid="question-dock"] > form button[type="submit"]'));
});

it("answered speech displays the transcript and uncalibrated coach notes without a numeric grade", () => {
	const spoken: SpokenAnswer = {
		transcript: "我们四位。", via: "speech", lang: "zh",
		assessment: { weakWords: [{ word: "四位", score: 38 }], textAgreement: 90, pitchSimilarity: 76 },
	};
	const answer = buildAnswer(qd, { spoken, confidence: 70, thinking: "I need a people counter." }, "quiz");
	const html = renderToStaticMarkup(context(<AnsweredCard answer={answer} input={input} />));
	assert.match(html, /What I heard/);
	assert.match(html, /我们四位。/);
	assert.match(html, /Awaiting review/);
	assert.match(html, /Rough reference/);
	assert.match(html, /四位/);
	const { document } = parseHTML(`<html><body>${html}</body></html>`);
	assert.doesNotMatch(document.body.textContent!, /Score:|38|76|90%|incorrect/);
});

describe("recorded answers", () => {
	let root: Root;
	let host: HTMLDivElement;
	let dom: ReturnType<typeof parseHTML>;
	let createRoot: typeof import("react-dom/client").createRoot;
	let requests: Array<{ url: string; form: FormData }>;
	let stoppedTracks: number;
	const globals = globalThis as Record<string, unknown>;
	const saved = new Map<string, PropertyDescriptor | undefined>();
	let assessmentFails = false;
	let microphoneDenied = false;
	let emptyTranscript = false;
	let direct = false;
	let holdResponseFor: "stt" | "assess" | "analyze" | null = null;
	let analysisFails: "recognition" | "analysis" | "network" | false = false;
	let releaseResponse: (() => void) | undefined;

	class Recorder {
		static isTypeSupported() { return true; }
		mimeType = "audio/webm";
		state = "inactive";
		ondataavailable: ((event: { data: Blob }) => void) | null = null;
		onstop: (() => void) | null = null;
		start() { this.state = "recording"; }
		stop() {
			this.state = "inactive";
			this.ondataavailable!({ data: new Blob(["test audio"], { type: this.mimeType }) });
			this.onstop!();
		}
	}

	before(async () => {
		dom = parseHTML("<html><body></body></html>");
		for (const key of ["window", "document", "navigator", "HTMLElement", "MediaRecorder", "fetch", "IS_REACT_ACT_ENVIRONMENT"]) {
			saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		}
		Object.defineProperties(globalThis, {
			window: { configurable: true, value: dom.window },
			document: { configurable: true, value: dom.document },
			HTMLElement: { configurable: true, value: dom.window.HTMLElement },
			MediaRecorder: { configurable: true, value: Recorder },
			IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
			navigator: { configurable: true, value: {
				language: "en", userAgent: "node", mediaDevices: { getUserMedia: async () => {
					if (microphoneDenied) throw new DOMException("Permission denied", "NotAllowedError");
					return { getTracks: () => [{ stop: () => { stoppedTracks++; } }] };
				} },
			} },
			fetch: { configurable: true, value: async (url: string, init: RequestInit) => {
				// The question card also prepares its visual aids in the background.
				if (url === "/api/language/notebook") return Response.json({ ok: true });
				if (url === "/api/illustrate") return Response.json({ ok: false }, { status: 502 });
				requests.push({ url, form: init.body as FormData });
				const response = url.endsWith("/assess")
					? assessmentFails ? new Response("offline", { status: 503 }) : Response.json(assessment)
					: url.endsWith("/analyze")
						? analysisFails === "recognition" ? Response.json({ detail: "recognition_failed" }, { status: 503 })
							: analysisFails === "network" ? new Response("404 page not found", { status: 404 }) : Response.json({
							...analysis, transcript: emptyTranscript ? "" : analysis.transcript, analysisFailed: analysisFails === "analysis",
							...(direct && {
								transcript: (init.body as FormData).get("text") ? "I analyze semiconductor." : "Um, I analysis 半导体.",
								lang: "en", scoringMode: "direct-audio", postprocessed: false, recast: "I analyze semiconductors.",
								observations: [{ category: "grammar", excerpt: "I analysis", detail: "Use a verb here." }],
								chineseTerms: [{ chinese: "半导体", english: "semiconductor" }],
							}),
						})
						: Response.json({ text: emptyTranscript ? "" : "我们四位。", lang: "zh", words: [], durationMs: 1500 });
				if (holdResponseFor && url.endsWith(`/${holdResponseFor}`)) {
					return new Promise<Response>((resolve) => { releaseResponse = () => resolve(response); });
				}
				return response;
			} },
		});
		Object.assign(dom.document, { oninput: null });
		({ createRoot } = await import("react-dom/client"));
	});

	after(() => {
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete globals[key];
		}
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		host.remove();
	});

	async function mount(children: React.ReactNode, wrap = context) {
		requests = [];
		stoppedTracks = 0;
		assessmentFails = false;
		analysisFails = false;
		microphoneDenied = false;
		emptyTranscript = false;
		direct = false;
		holdResponseFor = null;
		releaseResponse = undefined;
		host = document.createElement("div");
		document.body.append(host);
		root = createRoot(host);
		await act(async () => root.render(wrap(children)));
	}
	async function click(label: string) {
		const button = [...host.querySelectorAll<HTMLButtonElement>("button")]
			.find((node) => node.getAttribute("aria-label") === label || node.textContent === label)!;
		await act(async () => button.click());
	}

	it("records, shows elapsed time, recognises, assesses only with expected, and releases the microphone", async () => {
		let result: SpokenAnswer | undefined;
		await mount(<MicrophoneInput lang="zh-CN" expected="我们四位。" large onTranscript={(value) => { result = value; }} />);
		await click("Speak your answer");
		assert.match(host.textContent!, /Recording · 0:00/);
		assert.equal(host.querySelector('[aria-label="Stop recording"]')!.getAttribute("aria-pressed"), "true");
		await click("Stop recording");
		assert.equal(result!.transcript, "我们四位。");
		assert.equal(result!.via, "speech");
		assert.equal(result!.lang, "zh");
		assert.equal(result!.assessment!.weakWords![0]!.word, "四位");
		assert.deepEqual(requests.map(({ url }) => url), ["/api/speech/stt", "/api/speech/assess"]);
		assert.equal(requests[1]!.form.get("text"), "我们四位。");
		assert.equal(requests[0]!.form.get("lang"), "zh-CN");
		assert.ok(stoppedTracks > 0);
	});

	it("keeps recognised speech when acoustic comparison is unavailable", async () => {
		let result: SpokenAnswer | undefined;
		await mount(<MicrophoneInput lang="zh-CN" expected="我们四位。" onTranscript={(value) => { result = value; }} />);
		assessmentFails = true;
		await click("Speak your answer");
		await click("Stop recording");
		assert.equal(result!.transcript, "我们四位。");
		assert.equal(result!.assessment, undefined);
		assert.match(host.textContent!, /Speech comparison is unavailable/);
	});

	it("a spoken answer gets one full analysis, shows it, and correcting a misheard word keeps it", async () => {
		let response: AnswerRequest = {};
		function Harness() {
			const [value, setValue] = useState<AnswerRequest>({});
			return <SpokenAnswerInput input={{ ...input, expected: undefined }} value={value}
				onChange={(next) => { response = next; setValue(next); }} idPrefix="open-spoken" />;
		}
		await mount(<Harness />);
		await click("Speak your answer");
		await click("Stop recording");
		assert.deepEqual(requests.map(({ url }) => url), ["/api/speech/analyze"]);
		assert.equal(requests[0]!.form.get("text"), null, "free speech sends no reference sentence");
		const summary = response.spoken!.assessment!;
		assert.equal(response.spoken!.via, "speech");
		assert.equal(summary.reference, "transcript");
		assert.deepEqual(summary.unclearWords, ["四位"]);
		assert.equal(summary.fluency!.longPauses[0]!.where, "mid-sentence");
		assert.equal(summary.patterns![0]!.heardAs, "ʂ");
		assert.ok(!JSON.stringify(summary).includes("learner"), "per-frame pitch stays out of what the teacher receives");
		const notes = host.querySelector('[data-testid="speech-answer-notes"]')!.textContent!;
		assert.match(notes, /\/s\/ often sounds like \/ʂ\//);
		assert.match(notes, /Stopped mid-sentence: after “我们” 0\.8 s/);
		assert.match(notes, /Fairly flat/);
		assert.doesNotMatch(notes, /70%/);
		assert.equal(host.querySelector("svg[role=img]"), null);
		assert.ok(host.querySelector('[data-testid="speech-marked-transcript"]'));
		const textarea = host.querySelector("textarea")!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!
				.call(textarea, "我们三位。");
			textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		});
		assert.equal(response.spoken!.transcript, "我们三位。");
		assert.equal(response.spoken!.via, "speech");
		assert.deepEqual(response.spoken!.assessment, summary);
		assert.equal(response.text, "我们三位。");
	});

	it("an unavailable analysis keeps the recognised words without uploading the audio again", async () => {
		let response: AnswerRequest = {};
		function Harness() {
			const [value, setValue] = useState<AnswerRequest>({});
			return <SpokenAnswerInput input={input} value={value}
				onChange={(next) => { response = next; setValue(next); }} idPrefix="fallback-spoken" />;
		}
		await mount(<Harness />);
		analysisFails = "analysis";
		await click("Speak your answer");
		await click("Stop recording");
		assert.deepEqual(requests.map(({ url }) => url), ["/api/speech/analyze"]);
		assert.equal(response.spoken!.transcript, "我们四位。");
		assert.equal(response.spoken!.assessment, undefined);
		assert.equal(host.querySelector('[role="alert"]'), null);
	});

	it("retries the original audio on analyze without silently using STT", async () => {
		let result: SpokenAnswer | undefined;
		await mount(<MicrophoneInput lang="en" analyse onTranscript={(value) => { result = value; }} />);
		analysisFails = "recognition";
		await click("Speak your answer");
		await click("Stop recording");
		assert.deepEqual(requests.map(({ url }) => url), ["/api/speech/analyze"]);
		assert.ok(host.querySelector('[role="alert"]'));
		analysisFails = false;
		await click("Retry recognition");
		assert.deepEqual(requests.map(({ url }) => url), ["/api/speech/analyze", "/api/speech/analyze"]);
		assert.equal(await (requests[1]!.form.get("audio") as File).text(), await (requests[0]!.form.get("audio") as File).text());
		assert.equal(result!.transcript, "我们四位。");
		assert.equal(host.querySelector('[role="alert"]'), null);
	});

	it("shows playback before feedback and attaches the second take to the first answer", async () => {
		let response: AnswerRequest = {};
		function Harness() {
			const [value, setValue] = useState<AnswerRequest>({});
			return <SpokenAnswerInput input={{ ...input, lang: "en", expected: undefined }} value={value}
				onChange={(next) => { response = next; setValue(next); }} idPrefix="direct-spoken" />;
		}
		await mount(<Harness />);
		direct = true;
		holdResponseFor = "analyze";
		await click("Speak your answer");
		await click("Stop recording");
		assert.ok(host.querySelector('audio[aria-label="Original recording"]'));
		assert.equal(host.querySelector('[data-testid="direct-speech-feedback"]'), null);
		await act(async () => releaseResponse!());
		assert.equal(host.querySelector("mark")!.textContent, "半导体");
		assert.doesNotMatch(host.textContent!, /Rough reference|Retry cleanup/);
		assert.equal(requests[0]!.form.get("enhance"), null);
		await click("Save word");
		assert.match(host.textContent!, /Saved/);
		await click("Shadow this version");
		holdResponseFor = null;
		await click("Record your shadowing");
		await click("Stop recording");
		assert.equal(requests[1]!.form.get("text"), "I analyze semiconductors.");
		assert.ok(host.querySelector('audio[aria-label="Shadowing recording"]'));
		assert.equal(response.spoken!.transcript, "Um, I analysis 半导体.");
		assert.deepEqual(response.spoken!.assessment!.shadowPractice, {
			target: "I analyze semiconductors.", transcript: "I analyze semiconductor.",
			observations: [{ category: "grammar", excerpt: "I analysis", detail: "Use a verb here." }],
		});
	});

	it("does not re-upload a recording when the gateway loses the analysis response", async () => {
		await mount(<MicrophoneInput lang="en" analyse onTranscript={() => assert.fail("No transcript yet")} />);
		analysisFails = "network";
		await click("Speak your answer");
		await click("Stop recording");
		assert.deepEqual(requests.map(({ url }) => url), ["/api/speech/analyze"]);
		assert.ok(host.querySelector('[role="alert"]'));
	});

	for (const { name, question, lang, target, sent } of [
		{ name: "explicit question tag wins over the session", question: "用中文回答。", lang: "en-GB", target: true, sent: "en-GB" },
		{ name: "session language wins over inference", question: "用英语说几句。", lang: undefined, target: true, sent: "zh-CN" },
		{ name: "ordinary session infers English from the Chinese prompt", question: "用英语说 30–60 秒：介绍一下你自己。想不起来的词先用中文说。", lang: undefined, target: false, sent: "en" },
		{ name: "ordinary session infers English from an English prompt", question: "Introduce yourself in English.", lang: undefined, target: false, sent: "en" },
		{ name: "ordinary session leaves recognition language unspecified", question: "请介绍一下你自己。", lang: undefined, target: false, sent: null },
	]) {
		it(name, async () => {
			await mount(<SpokenAnswerInput input={{ ...input, question, lang }} value={{}} onChange={() => {}} idPrefix="language-check" />,
				target ? context : (children) => <I18nProvider initialLocale="zh-CN">{children}</I18nProvider>);
			await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="microphone-input"] button')!.click());
			await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="microphone-input"] button')!.click());
			assert.deepEqual(requests.map(({ url }) => url), ["/api/speech/analyze"]);
			assert.equal(requests[0]!.form.get("lang"), sent);
		});
	}

	it("can switch to typing during recording and discards the cancelled recording", async () => {
		let response: AnswerRequest = {};
		function Harness() {
			const [value, setValue] = useState<AnswerRequest>({});
			return <SpokenAnswerInput input={input} value={value}
				onChange={(next) => { response = next; setValue(next); }} idPrefix="cancel-spoken" />;
		}
		await mount(<Harness />);
		await click("Speak your answer");
		await click("Type instead");
		assert.ok(host.querySelector("textarea"));
		assert.ok(stoppedTracks > 0);
		assert.equal(requests.length, 0);
		assert.equal(response.spoken, undefined);
	});

	for (const endpoint of ["analyze"] as const) {
		it(`a late ${endpoint} reply cannot overwrite typing after switching input modes`, async () => {
			let response: AnswerRequest = {};
			let changes = 0;
			function Harness() {
				const [value, setValue] = useState<AnswerRequest>({});
				return <SpokenAnswerInput input={input} value={value} idPrefix={`late-${endpoint}`}
					onChange={(next) => { response = next; changes++; setValue(next); }} />;
			}
			await mount(<Harness />);
			holdResponseFor = endpoint;
			await click("Speak your answer");
			await click("Stop recording");
			assert.ok(releaseResponse);
			await click("Type instead");
			const textarea = host.querySelector("textarea")!;
			await act(async () => {
				Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!
					.call(textarea, "我们三位。");
				textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
			});
			await click("Answer aloud");
			await act(async () => releaseResponse!());
			assert.equal(changes, 1);
			assert.deepEqual(response.spoken, { transcript: "我们三位。", via: "typed", lang: "zh-CN" });
			assert.equal(requests.length, 1);
		});
	}

	it("keeps native microphone Space and Enter out of the dock submission keyboard handler", async () => {
		await mount(<MicrophoneInput lang="zh-CN" onTranscript={() => {}} />);
		let bubbled = 0;
		const listener = () => { bubbled++; };
		window.addEventListener("keydown", listener);
		for (const key of [" ", "Enter", "Tab"]) {
			const event = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
			Object.assign(event, { key });
			await act(async () => host.querySelector("button")!.dispatchEvent(event));
			assert.equal(event.defaultPrevented, false);
		}
		window.removeEventListener("keydown", listener);
		assert.equal(bubbled, 0);
	});

	it("switches to typing by itself when the microphone is blocked", async () => {
		function Harness() {
			const [value, setValue] = useState<AnswerRequest>({});
			return <SpokenAnswerInput input={input} value={value} onChange={setValue} idPrefix="denied" />;
		}
		await mount(<Harness />);
		microphoneDenied = true;
		await click("Speak your answer");
		assert.match(host.textContent!, /switched to typing/);
		assert.ok(host.querySelector("textarea"));
		assert.equal(requests.length, 0);
	});

	it("does not turn silence into an answer", async () => {
		let result: SpokenAnswer | undefined;
		await mount(<MicrophoneInput lang="zh-CN" onTranscript={(value) => { result = value; }} />);
		emptyTranscript = true;
		await click("Speak your answer");
		await click("Stop recording");
		assert.equal(result, undefined);
		assert.match(host.textContent!, /No words recognised/);
	});

	it("appends spoken thinking in the native language and submits it with the restored spoken answer", async () => {
		let submitted: QuestionAnswerData | undefined;
		await mount(<QuestionDock toolName="quiz" toolCallId="thinking-1" input={input} expanded
			onExpand={() => {}} onSubmit={(answer) => { submitted = answer; }} dictationClaim={false}
			initialDraft={{
				selection: { selected: new Set(), otherSelected: false, dontKnow: false },
				thinking: "Need a counter.", other: "", text: "", confidenceIndex: 4,
				response: { spoken: { transcript: "我们四位。", via: "speech", lang: "zh" } },
			}} />);
		await click("Say your thinking");
		assert.equal(host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled, true);
		await click("Stop recording");
		assert.equal(requests.length, 1);
		assert.equal(requests[0]!.form.get("lang"), "en");
		await act(async () => host.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", {
			bubbles: true, cancelable: true,
		})));
		assert.equal(submitted!.spoken!.transcript, "我们四位。");
		assert.match(submitted!.thinking!, /^Need a counter\./);
		assert.match(submitted!.thinking!, /我们四位。/);
		assert.equal(submitted!.confidence, 90);
	});
});
