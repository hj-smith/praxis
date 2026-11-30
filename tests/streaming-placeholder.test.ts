import assert from "node:assert/strict";
import { test } from "node:test";

const { streamingShowsNothing } = await import("../components/chat.tsx");

test("the thinking placeholder stays while a streamed turn has nothing visible yet", () => {
	const user = { role: "user", parts: [{ type: "text", text: "间隔复习" }] };
	const assistant = (parts: { type: string; text?: string; state?: string }[]) => [user, { role: "assistant", parts }];
	assert.equal(streamingShowsNothing("ready", assistant([])), false, "not streaming: the normal rules apply");
	assert.equal(streamingShowsNothing("streaming", [user]), true, "the reply has not arrived");
	assert.equal(streamingShowsNothing("streaming", assistant([{ type: "reasoning", text: "" }])), true, "empty thinking from the Claude CLI");
	assert.equal(streamingShowsNothing("streaming", assistant([{ type: "reasoning", text: "" }, { type: "tool-ask_user_question", state: "input-streaming" }])), true, "a question still being written");
	assert.equal(streamingShowsNothing("streaming", assistant([{ type: "tool-ask_user_question", state: "input-available" }])), false, "the question is in the dock");
	assert.equal(streamingShowsNothing("streaming", assistant([{ type: "text", text: "我们先" }])), false, "text is on screen");
	assert.equal(streamingShowsNothing("streaming", assistant([{ type: "reasoning", text: "先想想" }])), false, "readable thinking is on screen");
	assert.equal(streamingShowsNothing("streaming", assistant([{ type: "tool-read", state: "input-streaming" }])), false, "other tools show their own working label");
});
