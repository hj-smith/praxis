import React, { act, useState } from "react";
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { DictationBar, useDictation } from "../components/dictation.tsx";
import { PracticeDock } from "../components/practice-dock.tsx";
import { SpokenAnswerInput } from "../components/answer-inputs/spoken.tsx";
import type { AnswerRequest } from "../src/core/index.ts";

class Recorder {
	state = "inactive";
	mimeType = "audio/mp4";
	ondataavailable?: (event: { data: Blob }) => void;
	onstop?: () => void;
	static isTypeSupported(type: string) { return type === "audio/mp4"; }
	start() { this.state = "recording"; }
	stop() {
		this.state = "inactive";
		this.ondataavailable?.({ data: new Blob(["fake mic input"]) });
		this.onstop?.();
	}
}

test("local chat, practice and spoken quiz send the displayed prompt and can retry their cleanup", async (t) => {
	const { document, window } = parseHTML("<html><body><div id='root'></div><div id='inline-question'></div></body></html>");
	const teacher = "上面的体积变化如何解释？";
	const problem = "玻璃在加压前后的质量相同。请解释体积变化。";
	const quiz = "为什么反应会加快？";
	const quizDetail = "考虑催化剂和活化能。";
	const raw = "原子间距变小";
	const corrected = "原子间距变小。";
	const sent: Array<{ path: string; context: string | null }> = [];
	let chatText = "";
	let practiceText = "";
	const practiceSubmissions: string[] = [];
	let quizAnswer = "";
	let mode: "chat" | "practice" | "quiz" = "chat";
	const mockFetch = async (url: string, init?: RequestInit) => {
		if (url === "/api/stt/token") return Response.json({}, { status: 503 });
		if (url === "/api/settings") return Response.json({ settings: { version: 1, dictation: { language: "zh" } } });
		if (url === "/api/speech/health") return Response.json({ ok: true });
		if (url === "/api/speech/stt" || url === "/api/speech/analyze") {
			if (typeof init?.body === "string") {
				const data = JSON.parse(init.body);
				assert.equal(data.text, raw);
				sent.push({ path: "retry", context: data.context });
				return Response.json({ text: corrected, postprocessed: true });
			}
			assert.ok(init?.body instanceof FormData);
			assert.ok(init.body.get("audio") instanceof Blob);
			assert.equal(init.body.get("enhance"), "true");
			sent.push({ path: url, context: init.body.get("context") as string });
			return Response.json(url.endsWith("analyze")
				? { transcript: raw, rawText: raw, postprocessed: false, lang: "zh", reference: "transcript", scoringMode: "text-confidence-only", words: [] }
				: { text: raw, rawText: raw, postprocessed: false, lang: "zh" });
		}
		throw new Error("Unexpected request: " + url);
	};
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const [key, value] of Object.entries({
		window, document, React, CustomEvent: window.CustomEvent, MediaRecorder: Recorder,
		ResizeObserver: class { observe() {} disconnect() {} },
		navigator: { userAgent: "", platform: "", mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } },
		fetch: mockFetch, IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(document.getElementById("root")!);
	t.after(async () => {
		await act(async () => { root.unmount(); });
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	});
	function Session() {
		const [answer, setAnswer] = useState<AnswerRequest>({});
		const dictation = useDictation({ append: (text) => { chatText = text; } });
		return <div data-session-surface="">
			<div className="is-assistant">
				<div className="lh-source-passage" data-source-message-id="older">Older teacher message</div>
				<div className="lh-source-passage" data-source-message-id="latest">{teacher}</div>
			</div>
			{mode === "practice" && <PracticeDock problemCallId="practice" input={{ statement: problem }} expanded={false}
				inlineTarget={document.getElementById("inline-question")!}
				onExpand={() => {}} onSubmit={() => {}} customInput={{
					editor: <div data-testid="custom-question-editor" />, thinking: practiceText,
					onThinkingChange: (text) => { practiceText = text; }, ready: true,
					prepare: (read) => { practiceSubmissions.push(read()); },
				}} />}
			{mode === "quiz"
				? <SpokenAnswerInput idPrefix="quiz" input={{ question: quiz, details: quizDetail, nodeId: "test", type: "check", explanation: "", answerType: "spoken" }}
					value={answer} onChange={(value) => { quizAnswer = value.spoken?.transcript ?? ""; setAnswer(value); }} />
				: <DictationBar dictation={dictation} />}
		</div>;
	}
	const render = async () => { await act(async () => { root.render(<Session />); }); };
	const click = async (selector: string) => {
		const button = document.querySelector<HTMLButtonElement>(selector);
		assert.ok(button, selector);
		await act(async () => { button.dispatchEvent(new window.Event("click", { bubbles: true })); });
	};
	const mic = '[data-testid="dictation-toggle"]';
	const retry = '[data-testid="speech-tidy-retry"]';
	await render();
	await click(mic);
	await click(mic);
	assert.equal(sent.at(-1)?.context, teacher);
	assert.equal(chatText, raw);
	await click(retry);
	assert.match(document.body.textContent ?? "", /原子间距变小。/);
	assert.equal(chatText, raw);
	mode = "practice";
	await render();
	await click(mic);
	await click(mic);
	assert.equal(sent.at(-1)?.context, problem);
	assert.equal(practiceText, raw);
	await click(retry);
	assert.equal(practiceText, corrected);
	const inlineQuestion = document.getElementById("inline-question")!;
	assert.ok(inlineQuestion.querySelector('[data-testid="custom-question-editor"]'));
	assert.equal(inlineQuestion.querySelectorAll("button").length, 0);
	const composer = document.querySelector('[data-testid="composer"]')!;
	assert.equal(composer.querySelectorAll('button[type="submit"]').length, 1);
	await act(async () => { composer.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
	assert.deepEqual(practiceSubmissions, [corrected]);
	mode = "quiz";
	await render();
	await click('[data-testid="microphone-input"] button');
	await click('[data-testid="microphone-input"] button');
	assert.deepEqual(sent.at(-1), { path: "/api/speech/analyze", context: quiz + "\n" + quizDetail });
	assert.equal(quizAnswer, raw);
	await click(retry);
	assert.equal(quizAnswer, corrected);
	assert.deepEqual(sent.filter(({ path }) => path === "retry").map(({ context }) => context), [teacher, problem, quiz + "\n" + quizDetail]);
	assert.equal(document.querySelector(retry), null);
});
