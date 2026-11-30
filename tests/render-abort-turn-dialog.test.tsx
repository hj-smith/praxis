import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { it } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Chat } from "../components/chat.tsx";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

const question = fauxAssistantMessage([
	fauxToolCall("explain", { question: "Why?", correctAnswer: "Because." }, { id: "question" }),
], { stopReason: "toolUse" });
const problem = fauxAssistantMessage([
	fauxToolCall("problem", { statement: "Find the result.", mode: "recall", target: ["fixture"], modelSolution: "Result." }, { id: "problem" }),
], { stopReason: "toolUse" });

for (const { label, messages, path, kind, inFlight, inputType } of [
	{ label: "stops the running turn", messages: [], path: "/api/activity/abort", inFlight: true },
	{ label: "skips the pending question", messages: [{ ...question, id: "a-question" }], path: "/api/chats/one/dismiss", inputType: "dismiss" },
	{ label: "discards the active problem", messages: [
		{ ...problem, id: "a-problem" },
		{ id: "r-problem", role: "toolResult" as const, toolCallId: "problem", toolName: "problem", content: [{ type: "text" as const, text: "Problem posed" }], isError: false, timestamp: 2 },
	], path: "/api/chats/one/dismiss", inputType: "dismiss-problem", kind: "practice" as const },
]) {
	it(`Esc ${label} on the first press, without confirmation`, async (t) => {
		const requests: unknown[] = [];
		const observer = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
		Object.assign(globalThis, { ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
		t.after(() => {
			if (observer) Object.defineProperty(globalThis, "ResizeObserver", observer);
			else Reflect.deleteProperty(globalThis, "ResizeObserver");
		});
		const fixture = await mountPluginChrome({ activate() {} },
			<Chat chatId="one" title="Fixture" kind={kind} initialMessages={messages} initiallyInFlight={inFlight} />,
			{
				pathname: "/chat/one",
				prepareDom(dom) {
					const values = new Map<string, string>();
					const prototype = dom.window.HTMLElement.prototype;
					Object.defineProperty(prototype, "getAnimations", { configurable: true, value: () => [] });
					Object.defineProperty(prototype, "offsetWidth", { configurable: true, get() { return this.clientWidth; } });
					Object.defineProperty(dom.window, "location", { configurable: true, value: new URL("http://fixture/chat/one") });
					Object.defineProperty(dom.window, "localStorage", { configurable: true, value: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) } });
				},
				fetch: async (input, init) => {
					const url = String(input);
					if (url === path && init?.method === "POST") {
						requests.push(JSON.parse(String(init.body)));
						return Response.json({ ok: true });
					}
					if (url === "/api/chats/one") return Response.json({ id: "one", messages, turnInFlight: inFlight });
					if (url === "/api/jobs?chatId=one") return Response.json({ jobs: [], turnInFlight: inFlight });
					if (url === "/api/chats/one/side-chats") return Response.json({ threads: [] });
					if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
					return Response.json({});
				},
			},
		);
		try {
			await act(async () => { window.dispatchEvent(new window.Event("lh:kbd-abort-turn")); });
			assert.equal(fixture.document.querySelector('[data-testid="abort-turn-dialog"]'), null);
			assert.equal(requests.length, 1);
			if (inputType) assert.equal((requests[0] as { input: { type: string } }).input.type, inputType);
			else assert.deepEqual(requests[0], { kind: "turn", id: "one" });
		} finally {
			await fixture.close();
		}
	});
}
