import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { ScenePractice } from "../components/language/scene-practice.tsx";
import { SceneHeader } from "../components/language/scene-header.tsx";
import { SceneLineRow } from "../components/language/scene-lines.tsx";
import { SceneReview } from "../components/language/scene-review.tsx";
import { SceneCoachInput, SceneCoachNotes } from "../components/language/scene-coach.tsx";
import { SceneComposer } from "../components/language/scene-composer.tsx";
import { SceneSessionProvider, sceneCoachNotes, useSceneSession } from "../components/language/scene-session.tsx";
import type { ScenePracticeProps } from "../components/language/scene-practice.tsx";
import { assignSceneVoices, SceneVoicesProvider, useSceneVoice, useSceneVoices } from "../components/language/scene-voices.ts";
import { sceneFixture, sceneFinishedFixture, sceneConclusionFixture, sceneCoachFixture } from "../components/language/scene-fixtures.ts";
import { LanguageProvider, SessionLanguageProvider } from "../components/language/language-context.tsx";
import { I18nProvider } from "../lib/i18n/provider.tsx";
import { ProblemCard, ConcludeCard } from "../components/practice-cards.tsx";
import type { LhMessage, SceneState, SceneTurnRequest, SceneTurnResponse, SpokenAnswer } from "../src/core/index.ts";
import type { SpeechVoice } from "../components/speech/types.ts";

const voices: SpeechVoice[] = [
	{ id: "ef_dora", lang: ["es"], engine: "kokoro", description: "es, female, dora" },
	{ id: "am_adam", lang: ["en"], engine: "kokoro", description: "en, male, adam" },
	{ id: "af_heart", lang: ["en"], engine: "kokoro", description: "en, female, heart" },
	{ id: "af_bella", lang: ["en"], engine: "kokoro", description: "en, female, bella" },
];

test("voice assignment follows language, gender, and cast order independent of service list order", () => {
	const cast = [
		{ id: "first", name: "Ann", persona: "hidden", gender: "f" as const },
		{ id: "second", name: "Ben", persona: "hidden", gender: "m" as const },
		{ id: "third", name: "Cara", persona: "hidden", gender: "f" as const },
	];
	assert.deepEqual(assignSceneVoices(cast, voices, "en-US"), {
		first: "af_bella", second: "am_adam", third: "af_heart",
	});
	assert.deepEqual(assignSceneVoices(cast, [...voices].reverse(), "en-US"), assignSceneVoices(cast, voices, "en-US"));
	assert.deepEqual(assignSceneVoices(cast, voices, "fr"), { first: undefined, second: undefined, third: undefined });
	assert.equal(assignSceneVoices([{ ...cast[0]!, voice: "explicit-voice" }], voices, "en").first, "explicit-voice");
});

test("speaker lookup accepts the committed cast id and display name", () => {
	function Probe() {
		return <span>{useSceneVoice("waiter")} / {useSceneVoice("小林")} / {useSceneVoice("unknown")}</span>;
	}
	const html = renderToStaticMarkup(<SceneVoicesProvider cast={sceneFixture.spec.cast} voices={{ waiter: "af_heart" }}>
		<Probe />
	</SceneVoicesProvider>);
	assert.match(html, /af_heart \/ af_heart/);
});

test("scene header shows the situation, role and completed goals without exposing director commitments", () => {
	const html = renderToStaticMarkup(<SceneHeader spec={sceneFixture.spec} goalsDone={sceneFixture.goalsDone} />);
	assert.match(html, /傍晚/);
	assert.match(html, /带朋友来吃晚饭的客人/);
	assert.match(html, /data-goal-done="true"/);
	assert.match(html, /data-goal-done="false"/);
	assert.doesNotMatch(html, /HIDDEN_|persona|expected|demand|beats/);
});

test("initial scene is microphone first with confirmation and optional listening controls", () => {
	const html = renderToStaticMarkup(<ScenePractice state={sceneFixture} chatId="fixture" onCoach={() => {}} onEnd={() => {}} />);
	const { document } = parseHTML(html);
	assert.ok(document.querySelector('[data-testid="microphone-input"]'));
	assert.ok(document.querySelector('[data-testid="scene-composer"]'));
	assert.match(html, /Read replies aloud|Listen without text|Your turn to speak/);
	assert.doesNotMatch(html, /HIDDEN_|Score|Self.assess|CEFR/);
	assert.equal(document.querySelectorAll('[data-testid="scene-character-line"]').length, 3);
	assert.match(html, /overflow-y-auto/);
	assert.equal(
		document.querySelector<HTMLElement>('[data-testid="scene-practice"]')!.style.height,
		"min(48rem, calc(100dvh / var(--lh-ui-scale, 1) - 10rem))",
	);
});

test("listen-only lines omit character words from DOM and accessible labels", () => {
	const line = sceneFixture.lines[0]!;
	const html = renderToStaticMarkup(<SceneLineRow
		line={line} cast={sceneFixture.spec.cast} lang="zh-CN" listenOnly active={false} loading={false}
		onPlay={() => {}} onStop={() => {}}
	/>);
	assert.doesNotMatch(html, /欢迎光临|请问几位/);
	assert.match(html, /Show this line|Listen again|Listen slowly/);
	assert.match(html, /aria-expanded="false"/);
});

test("coach notes have a separate labelled surface, while the review contains no scores or self ratings", () => {
	const notes = renderToStaticMarkup(<SceneCoachNotes notes={sceneCoachFixture} busy />);
	assert.match(notes, /Coach’s note/);
	assert.match(notes, /对方改变什么/);
	assert.doesNotMatch(notes, /scene-character-line/);
	const recap = renderToStaticMarkup(<SceneReview state={sceneFinishedFixture} {...sceneConclusionFixture} />);
	assert.match(recap, /Conversation review|One way the conversation could go/);
	assert.match(recap, /data-testid="scene-original-lines"/);
	assert.match(recap, /我们吃不太辣。可以少放一点辣椒吗？/);
	assert.match(recap, /不太能吃辣/);
	assert.doesNotMatch(recap, /HIDDEN_|Score|Self.assess|Metadata/);
	assert.match(recap, /data-testid="say-line"/);
});

test("scene tool cards render the view seam's scene and retain ordinary cards for other problems", () => {
	const scenePart = {
		type: "tool-problem", state: "input-available" as const, toolCallId: sceneFixture.problemCallId,
		input: { mode: "scene", statement: "SCENE_STATEMENT", modelSolution: "HIDDEN_MODEL_SOLUTION" }, scene: sceneFixture,
	};
	const posed = renderToStaticMarkup(<ProblemCard part={scenePart} />);
	assert.match(posed, /scene-header/);
	assert.doesNotMatch(posed, /HIDDEN_|SCENE_STATEMENT/);
	const concluded = renderToStaticMarkup(<ConcludeCard part={{
		...scenePart, type: "tool-conclude", input: { outcome: "solved", verdict: "You asked for a quiet table." },
		reveal: "A model dialogue.", scene: sceneFinishedFixture,
	}} />);
	assert.match(concluded, /scene-recap|You asked for a quiet table|A model dialogue/);
	assert.doesNotMatch(concluded, /Metadata|Score/);
});

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
});
Object.assign(dom.document, { oninput: null });
Object.defineProperty(dom.window.HTMLElement.prototype, "scrollTop", { configurable: true, writable: true, value: 0 });
Object.defineProperty(dom.window.HTMLElement.prototype, "scrollHeight", { configurable: true, value: 600 });
Object.defineProperty(dom.window.HTMLTextAreaElement.prototype, "defaultValue", {
	configurable: true,
	get(this: HTMLTextAreaElement) { return this.textContent; },
	set(this: HTMLTextAreaElement, value: string) { this.textContent = value; },
});
Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
	language: "en", userAgent: "node", mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) },
} });

class FakeRecorder {
	static isTypeSupported() { return true; }
	state = "inactive";
	mimeType = "audio/webm";
	ondataavailable: ((event: { data: Blob }) => void) | null = null;
	onstop: (() => void) | null = null;
	start() { this.state = "recording"; }
	stop() {
		this.state = "inactive";
		queueMicrotask(() => {
			this.ondataavailable!({ data: new Blob(["fixture recording"], { type: this.mimeType }) });
			this.onstop!();
		});
	}
}
class FakeAudio {
	onended: (() => void) | null = null;
	onerror: (() => void) | null = null;
	play() { queueMicrotask(() => this.onended?.()); return Promise.resolve(); }
	pause() {}
	removeAttribute() {}
}
Object.assign(globalThis, { MediaRecorder: FakeRecorder, Audio: FakeAudio });
const { createRoot } = await import("react-dom/client");
const roots: ReturnType<typeof createRoot>[] = [];
const originalFetch = globalThis.fetch;
afterEach(async () => {
	for (const root of roots.splice(0)) await act(async () => root.unmount());
	document.body.innerHTML = "";
	globalThis.fetch = originalFetch;
});

function mount(element: React.ReactNode) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	roots.push(root);
	return { host, root, render: () => root.render(element) };
}

test("StrictMode's aborted voice lookup does not announce default voices before the real list arrives", async () => {
	let lookups = 0;
	let release!: (response: Response) => void;
	globalThis.fetch = async (_url, init) => {
		lookups++;
		if (lookups === 1) return new Promise<Response>((_resolve, reject) => {
			init!.signal!.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")));
		});
		return new Promise<Response>((resolve) => { release = resolve; });
	};
	function Probe() {
		const result = useSceneVoices(sceneFixture.spec.cast, "en");
		return <span data-ready={result.ready}>{result.voices.waiter}</span>;
	}
	const view = mount(<React.StrictMode><Probe /></React.StrictMode>);
	await act(async () => view.render());
	assert.equal(lookups, 2);
	assert.equal(view.host.querySelector("span")!.getAttribute("data-ready"), "false");
	await act(async () => release(Response.json(voices)));
	assert.equal(view.host.querySelector("span")!.getAttribute("data-ready"), "true");
	assert.ok(view.host.textContent!.includes(assignSceneVoices(sceneFixture.spec.cast, voices, "en").waiter!));
});

test("automatic character speech waits for the saved session language and uses its cast voice", async () => {
	let releaseLanguage!: (response: Response) => void;
	const spoken: Array<{ lang: string; voice: string }> = [];
	globalThis.fetch = async (url, init) => {
		if (String(url) === "/api/chats/language-fixture") {
			return new Promise<Response>((resolve) => { releaseLanguage = resolve; });
		}
		if (String(url) === "/api/speech/voices") return Response.json([
			...voices, { id: "ef_dora", engine: "kokoro", lang: ["es"], description: "es, female" },
		]);
		assert.equal(String(url), "/api/speech/tts");
		spoken.push(JSON.parse(init!.body as string));
		return new Response(new Blob(["wav"], { type: "audio/wav" }));
	};
	const state: SceneState = {
		...sceneFixture,
		lines: [{ ...sceneFixture.lines[0]!, text: "Buenas tardes." }],
		spec: { ...sceneFixture.spec, opening: { speaker: "waiter", text: "Buenas tardes." } },
	};
	const view = mount(<SessionLanguageProvider chatId="language-fixture">
		<ScenePractice state={state} chatId="language-fixture" onCoach={() => {}} onEnd={() => {}} />
	</SessionLanguageProvider>);
	await act(async () => view.render());
	assert.equal(spoken.length, 0);
	await act(async () => releaseLanguage(Response.json({ language: { target: "es", native: "en" } })));
	assert.equal(spoken.length, 1);
	assert.equal(spoken[0]!.lang, "es");
	assert.equal(spoken[0]!.voice, "ef_dora");
});

function button(host: HTMLElement, text: string): HTMLButtonElement {
	return [...host.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent!.includes(text))!;
}

function mockSpeechFetch(onTurn?: (request: SceneTurnRequest) => Promise<Response>) {
	globalThis.fetch = async (url, init) => {
		if (String(url) === "/api/speech/voices") return Response.json(voices);
		if (String(url) === "/api/speech/tts") return new Response(new Blob(["wav"], { type: "audio/wav" }));
		if (String(url) === "/api/speech/stt") {
			const form = init!.body as FormData;
			assert.equal(form.get("lang"), "zh-CN");
			return Response.json({ text: "我们三位。", lang: "zh", words: [], durationMs: 1000 });
		}
		return onTurn!(JSON.parse(init!.body as string) as SceneTurnRequest);
	};
}

test("a recording becomes an editable transcript and sends only after confirmation", async () => {
	mockSpeechFetch();
	const sent: SpokenAnswer[] = [];
	const view = mount(<SceneComposer lang="zh-CN" disabled={false} onSend={(answer) => sent.push(answer)} />);
	await act(async () => view.render());
	await act(async () => button(view.host, "Your turn to speak").click());
	assert.match(view.host.textContent!, /Recording/);
	await act(async () => button(view.host, "Stop recording").click());
	assert.equal(sent.length, 0);
	assert.equal(view.host.querySelector<HTMLTextAreaElement>("textarea")!.value, "我们三位。");
	assert.match(view.host.textContent!, /Record again|Check the words before sending/);
	await act(async () => button(view.host, "Send reply").click());
	assert.deepEqual(sent, [{ transcript: "我们三位。", via: "speech", lang: "zh" }]);
});

test("automatic sending is opt-in and typing stays available", async () => {
	mockSpeechFetch();
	const sent: SpokenAnswer[] = [];
	const view = mount(<SceneComposer lang="zh-CN" disabled={false} onSend={(answer) => sent.push(answer)} />);
	await act(async () => view.render());
	const automatic = view.host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
	assert.equal(automatic.checked, false);
	await act(async () => {
		automatic.checked = true;
		automatic.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
	});
	await act(async () => button(view.host, "Your turn to speak").click());
	await act(async () => button(view.host, "Stop recording").click());
	assert.equal(sent.length, 1);
	await act(async () => button(view.host, "Type instead").click());
	assert.ok(view.host.querySelector("textarea"));
});

test("listening can reveal an individual line and coach questions use a separate callback", async () => {
	const calls: string[] = [];
	const view = mount(<><SceneLineRow
		line={sceneFixture.lines[0]!} cast={sceneFixture.spec.cast} lang="zh-CN" listenOnly active={false} loading={false}
		onPlay={() => {}} onStop={() => {}}
	/><SceneCoachInput lang="en" disabled={false} onCoach={(text) => { calls.push(text); }} /></>);
	await act(async () => view.render());
	assert.doesNotMatch(view.host.textContent!, /欢迎光临/);
	await act(async () => button(view.host, "Show this line").click());
	assert.match(view.host.textContent!, /欢迎光临/);
	await act(async () => button(view.host, "Ask the coach").click());
	await act(async () => button(view.host, "Give me a hint").click());
	assert.deepEqual(calls, ["Give me a hint"]);
});

test("scene send displays the learner immediately, waits for reply, updates goals, and ends automatically", async () => {
	let received: SceneTurnRequest | undefined;
	let resolveReply!: (response: Response) => void;
	mockSpeechFetch(async (request) => {
		received = request;
		return new Promise<Response>((resolve) => { resolveReply = resolve; });
	});
	let ended = 0;
	let updated: SceneState | undefined;
	const view = mount(<LanguageProvider value={{ target: "zh-CN", native: "en" }}>
		<ScenePractice state={sceneFixture} chatId="fixture-chat" onCoach={() => {}}
			onEnd={() => { ended++; }} onStateChange={(next) => { updated = next; }} />
	</LanguageProvider>);
	await act(async () => view.render());
	await act(async () => button(view.host, "Your turn to speak").click());
	await act(async () => button(view.host, "Stop recording").click());
	await act(async () => button(view.host, "Send reply").click());
	assert.equal(received!.text, "我们三位。");
	assert.equal(received!.via, "speech");
	assert.ok(received!.clientRequestId);
	assert.match(view.host.textContent!, /The other person is replying/);
	const learnerLines = view.host.querySelectorAll('[data-testid="scene-learner-line"]');
	assert.match(learnerLines[learnerLines.length - 1]!.textContent!, /我们三位/);
	const result: SceneTurnResponse = {
		lines: [
			{ problemCallId: sceneFixture.problemCallId, role: "learner", text: received!.text, via: "speech" },
			{ problemCallId: sceneFixture.problemCallId, role: "character", speaker: "chef", text: "好，给你们做微辣的。", beatStatus: "done" },
		],
		activeBeat: null, goalsDone: [true, true], finished: true,
	};
	await act(async () => resolveReply(Response.json(result)));
	assert.equal(updated!.lines.length, sceneFixture.lines.length + 2);
	assert.deepEqual(updated!.goalsDone, [true, true]);
	assert.equal(ended, 1);
	assert.match(view.host.textContent!, /Everything is done|preparing your review/);
	assert.doesNotMatch(view.host.textContent!, /The other person is replying/);
});

test("an explicit retry retains the request id and avoids a second optimistic learner line", async () => {
	const requests: SceneTurnRequest[] = [];
	mockSpeechFetch(async (request) => {
		requests.push(request);
		return requests.length === 1 ? Response.json({ error: "unavailable" }, { status: 503 }) : Response.json({
			lines: [{ problemCallId: request.problemCallId, role: "learner", text: request.text, via: request.via }],
			activeBeat: "dish", goalsDone: [true, false], finished: false,
		});
	});
	const view = mount(<LanguageProvider value={{ target: "zh-CN", native: "en" }}>
		<ScenePractice state={sceneFixture} chatId="fixture-chat" onCoach={() => {}} onEnd={() => {}} />
	</LanguageProvider>);
	await act(async () => view.render());
	await act(async () => button(view.host, "Your turn to speak").click());
	await act(async () => button(view.host, "Stop recording").click());
	await act(async () => button(view.host, "Send reply").click());
	assert.match(view.host.textContent!, /hasn’t been confirmed/);
	await act(async () => button(view.host, "Send again").click());
	assert.equal(requests.length, 2);
	assert.equal(requests[0]!.clientRequestId, requests[1]!.clientRequestId);
	assert.equal(view.host.querySelectorAll('[data-testid="scene-learner-line"]').length, 2);
});

test("scene controls are translated in the Chinese locale", () => {
	const html = renderToStaticMarkup(<I18nProvider initialLocale="zh-CN">
		<ScenePractice state={sceneFixture} chatId="fixture" onCoach={() => {}} onEnd={() => {}} />
	</I18nProvider>);
	assert.match(html, /情景对话|只听不看|轮到你开口了|问教练/);
	assert.doesNotMatch(html, /Your turn|Listen without|Ask the coach/);
});

test("fixed scene context stays visible while initial and new dialogue scroll down and recap starts at its heading", async () => {
	mockSpeechFetch();
	const content = (state: SceneState, review = false, coachNotes = [] as typeof sceneCoachFixture) => <ScenePractice
		state={state} chatId="fixture" onCoach={() => {}} onEnd={() => {}}
		coachNotes={coachNotes}
		conclusion={review ? sceneConclusionFixture : undefined}
	/>;
	const view = mount(content(sceneFixture));
	await act(async () => view.render());
	const scroller = view.host.querySelector<HTMLDivElement>('[data-testid="scene-scroll"]')!;
	Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 900 });
	assert.equal(scroller.scrollTop, 600, "the current character line is visible on first mount");
	assert.equal(scroller.contains(view.host.querySelector('[data-testid="scene-header"]')), false);
	const next: SceneState = { ...sceneFixture, lines: [...sceneFixture.lines, {
		problemCallId: sceneFixture.problemCallId, role: "character", speaker: "chef", text: "需要我推荐一道菜吗？",
	}] };
	await act(async () => view.root.render(content(next)));
	assert.equal(scroller.scrollTop, 900);
	scroller.scrollTop = 100;
	await act(async () => view.root.render(content(next, false, sceneCoachFixture)));
	assert.equal(scroller.scrollTop, 900, "new coach notes scroll into view without moving the fixed header");
	await act(async () => view.root.render(content(sceneFinishedFixture, true)));
	assert.equal(scroller.scrollTop, 0);
	assert.match(scroller.textContent!, /^Conversation review/);
	assert.equal(view.host.querySelectorAll('[data-testid="scene-character-line"]').length, 0);
});

const posedMessages = (): LhMessage[] => [{
	id: "scene-pose", role: "assistant", content: [{
		type: "toolCall", id: sceneFixture.problemCallId, name: "problem",
		arguments: { mode: "scene", scene: sceneFixture.spec, statement: "Restaurant" },
	}],
}, {
	id: "scene-ack", role: "toolResult", toolCallId: sceneFixture.problemCallId, toolName: "problem",
	content: [{ type: "text", text: "Problem posed" }], details: null, isError: false,
}] as unknown as LhMessage[];

test("session provider holds working until the main stream busy cycle ends and renders coach prose separately", async () => {
	const posted: unknown[] = [];
	globalThis.fetch = async (_url, init) => {
		posted.push(JSON.parse(init!.body as string));
		return Response.json({ accepted: true });
	};
	let attached = 0;
	let synced = 0;
	let captured: ScenePracticeProps | undefined;
	function Probe() { captured = useSceneSession(sceneFixture.problemCallId); return <span>{captured?.coachNotes?.length}</span>; }
	const content = (messages: LhMessage[], busy = false) => <SceneSessionProvider
		chatId="scene-test" messages={messages} busy={busy}
		onTurnAccepted={() => { attached++; }} onStateChange={() => { synced++; }}
	><Probe /></SceneSessionProvider>;
	const view = mount(content(posedMessages()));
	await act(async () => view.render());
	assert.ok(captured);
	await act(async () => { await captured!.onCoach("How can I ask about spice?"); });
	assert.equal(attached, 1);
	assert.equal(captured!.coachBusy, true);
	assert.equal(captured!.disabled, true);
	assert.deepEqual(posted[0], { chatId: "scene-test", input: {
		type: "scene-coach", problemCallId: sceneFixture.problemCallId, text: "How can I ask about spice?",
	} });
	const coachMessages = [...posedMessages(), {
		id: "coach-request", role: "custom", customType: "scene-coach", content: "coach request",
		details: { problemCallId: sceneFixture.problemCallId, text: "How can I ask about spice?" },
	}, { id: "coach-answer", role: "assistant", content: [{ type: "text", text: "Ask what the cook can change." }] }] as LhMessage[];
	await act(async () => view.root.render(content(coachMessages)));
	assert.equal(captured!.coachBusy, true, "an unchanged false busy prop does not clear an accepted request");
	await act(async () => view.root.render(content(coachMessages, true)));
	assert.equal(captured!.coachBusy, true, "the request remains active while the main stream runs");
	assert.deepEqual(captured!.coachNotes, [{
		id: "coach-answer", question: "How can I ask about spice?", text: "Ask what the cook can change.",
	}]);
	await act(async () => view.root.render(content(coachMessages, false)));
	assert.equal(captured!.coachBusy, false);
	assert.equal(captured!.disabled, false);
	await act(async () => { captured!.onStateChange!(sceneFixture); });
	assert.equal(synced, 1);
	await act(async () => captured!.onEnd());
	assert.deepEqual(posted[1], { chatId: "scene-test", input: { type: "scene-end", problemCallId: sceneFixture.problemCallId } });
	assert.equal(captured!.disabled, true);
	await act(async () => view.root.render(content(coachMessages, true)));
	assert.equal(captured!.disabled, true);
	await act(async () => view.root.render(content(coachMessages, false)));
	assert.equal(captured!.disabled, false);
});

test("coach prose ends at a character line and a failed coach request preserves the question", async () => {
	const messages = [{
		id: "request", role: "custom", customType: "scene-coach",
		details: { problemCallId: sceneFixture.problemCallId, text: "Hint?" },
	}, { id: "note", role: "assistant", content: [{ type: "text", text: "Try a request." }] }, {
		id: "character", role: "custom", customType: "scene-line", details: sceneFixture.lines[0],
	}, { id: "other", role: "assistant", content: [{ type: "text", text: "Not a coach note." }] }] as unknown as LhMessage[];
	assert.deepEqual(sceneCoachNotes(messages, sceneFixture.problemCallId).map((note) => note.id), ["note"]);
	const view = mount(<SceneCoachInput lang="en" disabled={false} onCoach={async () => { throw new Error("offline"); }} />);
	await act(async () => view.render());
	await act(async () => button(view.host, "Ask the coach").click());
	await act(async () => button(view.host, "Give me a hint").click());
	assert.match(view.host.textContent!, /couldn’t reply/);
	assert.equal(view.host.querySelector<HTMLTextAreaElement>("textarea")!.value, "Give me a hint");
});

test("automatic end failure is shown once and only an explicit click retries", async () => {
	mockSpeechFetch();
	let attempts = 0;
	const unfinishedReview: SceneState = { ...sceneFinishedFixture, concluded: false };
	const view = mount(<ScenePractice state={unfinishedReview} chatId="fixture" onCoach={() => {}}
		onEnd={async () => { attempts++; throw new Error("coach unavailable"); }} />);
	await act(async () => view.render());
	assert.equal(attempts, 1);
	assert.match(view.host.textContent!, /Couldn’t prepare the review/);
	assert.doesNotMatch(view.host.textContent!, /The coach is preparing your review/);
	await act(async () => button(view.host, "End conversation").click());
	assert.equal(attempts, 2);
	assert.match(view.host.textContent!, /Couldn’t prepare the review/);
});

test("HTTP coach and end failures are caught by the connected UI and remain explicitly retryable", async () => {
	let requests = 0;
	globalThis.fetch = async (url) => {
		if (String(url) === "/api/speech/voices") return Response.json([]);
		if (String(url) === "/api/speech/tts") return new Response(new Blob(["wav"], { type: "audio/wav" }));
		requests++;
		return Response.json({ error: "offline" }, { status: 503 });
	};
	function ConnectedScene() {
		const props = useSceneSession(sceneFixture.problemCallId)!;
		return <ScenePractice {...props} />;
	}
	const view = mount(<SceneSessionProvider chatId="fixture" messages={posedMessages()} busy={false}
		onTurnAccepted={() => {}} onStateChange={() => {}}><ConnectedScene /></SceneSessionProvider>);
	await act(async () => view.render());
	await act(async () => button(view.host, "Ask the coach").click());
	await act(async () => button(view.host, "Give me a hint").click());
	assert.equal(requests, 1);
	assert.match(view.host.textContent!, /couldn’t reply/);
	assert.equal(view.host.querySelector<HTMLTextAreaElement>("textarea")!.value, "Give me a hint");
	await act(async () => button(view.host, "End conversation").click());
	assert.equal(requests, 2);
	assert.match(view.host.textContent!, /Couldn’t prepare the review/);
	await act(async () => button(view.host, "End conversation").click());
	assert.equal(requests, 3);
});
