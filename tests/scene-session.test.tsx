import React from "react";
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SceneSessionProvider, useSceneSession } from "../components/language/scene-session";
import { sceneFixture } from "../components/language/scene-fixtures";
import type { LhMessage } from "../src/core";

(globalThis as Record<string, unknown>).React = React;

const problemCallId = sceneFixture.problemCallId;
const messages = [
	{
		id: "scene-pose", role: "assistant", api: "openai-completions", provider: "fixture", model: "fixture",
		content: [{ type: "toolCall", id: problemCallId, name: "problem", arguments: {
			mode: "scene", scene: sceneFixture.spec,
		} }],
		usage: {
			input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse", timestamp: 0,
	},
	{
		id: "scene-ack", role: "toolResult", toolCallId: problemCallId, toolName: "problem",
		content: [], isError: false, timestamp: 1,
	},
] as unknown as LhMessage[];

test("ordinary practice has no scene session without a provider", () => {
	let session: ReturnType<typeof useSceneSession>;
	function Probe() {
		session = useSceneSession(problemCallId);
		return null;
	}
	renderToStaticMarkup(<Probe />);
	assert.equal(session, undefined);
});

test("scene session folds native messages and targets coach/end requests at the requested problem", async (t) => {
	let session: ReturnType<typeof useSceneSession>;
	const requests: unknown[] = [];
	let accepted = 0;
	let refreshed = 0;
	t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init: RequestInit) => {
		requests.push(JSON.parse(init.body as string));
		return Response.json({ accepted: true });
	});
	function Probe() {
		session = useSceneSession(problemCallId);
		return <span>{session!.state.spec.opening.text}</span>;
	}
	const html = renderToStaticMarkup(<SceneSessionProvider chatId="fixture-chat" messages={messages} busy={false}
		onTurnAccepted={() => { accepted++; }} onStateChange={() => { refreshed++; }}>
		<Probe />
	</SceneSessionProvider>);
	assert.match(html, /欢迎光临/);
	assert.equal(session!.chatId, "fixture-chat");
	assert.equal(session!.state.activeBeat, "table");
	assert.equal(session!.coachBusy, false);
	await session!.onCoach("Give me a hint");
	await session!.onEnd();
	session!.onStateChange!(session!.state);
	assert.deepEqual(requests, [
		{ chatId: "fixture-chat", input: { type: "scene-coach", problemCallId, text: "Give me a hint" } },
		{ chatId: "fixture-chat", input: { type: "scene-end", problemCallId } },
	]);
	assert.equal(accepted, 2);
	assert.equal(refreshed, 1);
});

test("a different problem id does not borrow the active scene", () => {
	let session: ReturnType<typeof useSceneSession>;
	function Probe() {
		session = useSceneSession("other-problem");
		return null;
	}
	renderToStaticMarkup(<SceneSessionProvider chatId="fixture-chat" messages={messages} busy={false}
		onTurnAccepted={() => {}} onStateChange={() => {}}><Probe /></SceneSessionProvider>);
	assert.equal(session, undefined);
});
