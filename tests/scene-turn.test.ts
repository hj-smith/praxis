import assert from "node:assert/strict";
import { it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import { scenePose, sceneSpec, toolPair } from "./helpers/scene.ts";
import { sceneSpecProblems, sceneSpecSchema, sceneStateOf } from "../src/core/scene.ts";
import { activeProblemOf, newSceneLineMessage, toLlmMessages } from "../src/core/native-messages.ts";
import { inputAppends, parseChatInput } from "../src/core/input-events.ts";
import { createSceneTurnService, SceneTurnError, sceneTurnResponse } from "../src/server/scene.ts";
import { chatStore } from "../src/store/chats.ts";
import { beginTurn, endTurn, isTurnRunning } from "../src/server/turn-liveness.ts";
import { characterSystemPrompt, runSceneCharacter, type CharacterInput, type CharacterReply } from "../src/agent/scene/character.ts";
import { problemInputObject, problemTool, concludeTool } from "../src/agent/tools/practice.ts";
import { validateToolArguments } from "@earendil-works/pi-ai";

const nodes = [{ id: "n_count", name: "Counting" }, { id: "n_order", name: "Ordering" }];

function fixture(replies: Array<CharacterReply | Error>) {
	const chat = chatStore.createChat("餐馆情景", "practice", { target: "es", native: "zh-CN" });
	chatStore.saveMessages(chat.id, scenePose());
	const calls: CharacterInput[] = [];
	const run = createSceneTurnService({
		chatStore, begin: beginTurn, end: endTurn, compacting: () => false,
		character: () => async (input) => {
			calls.push(input);
			const reply = replies.shift()!;
			if (reply instanceof Error) throw reply;
			return reply;
		},
	});
	const request = { problemCallId: "scene_p", text: "Somos cuatro", via: "typed" as const, clientRequestId: "r1" };
	return { chat, run, calls, request };
}

it("scene schema enforces cast/beats/goals limits and semantic ids, speakers, goals and proposition targets", () => {
	assert.equal(Value.Check(sceneSpecSchema, sceneSpec), true);
	assert.deepEqual(sceneSpecProblems(sceneSpec, nodes), []);
	for (const [key, count] of [["cast", 0], ["cast", 4], ["beats", 1], ["beats", 9], ["goals", 0], ["goals", 5]] as const) {
		assert.equal(Value.Check(sceneSpecSchema, { ...sceneSpec, [key]: Array.from({ length: count }, () => sceneSpec[key][0]) }), false);
	}
	assert.match(sceneSpecProblems({ ...sceneSpec, cast: [sceneSpec.cast[0]!, sceneSpec.cast[0]!] }, nodes).join(), /unique/);
	assert.match(sceneSpecProblems({ ...sceneSpec, opening: { speaker: "missing", text: "hi" } }, nodes).join(), /opening.speaker/);
	for (const change of [{ speaker: "missing" }, { goal: 2 }, { goal: -1 }, { target: ["unknown"] }]) {
		assert.ok(sceneSpecProblems({ ...sceneSpec, beats: [{ ...sceneSpec.beats[0]!, ...change }, sceneSpec.beats[1]!] }, nodes).length);
	}
});

it("scene mode requires scene and normalizes beat targets; the active problem gate permits conclude only", async () => {
	const gate = { problemActive: false };
	const tool = problemTool(gate, () => nodes);
	const input = { statement: "点餐", mode: "scene", modelSolution: "示范", scene: sceneSpec };
	assert.equal(Value.Check(problemInputObject, input), true);
	const missing = await tool.execute("p0", { ...input, mode: "scene", scene: undefined });
	assert.equal(missing.isError, true);
	assert.equal(gate.problemActive, false);
	const raw = { ...input, scene: { ...sceneSpec, beats: sceneSpec.beats.map((beat) => ({ ...beat, target: ["Counting"] })) } };
	const prepared = tool.prepareArguments!(raw);
	const args = validateToolArguments(tool, { type: "toolCall", name: "problem", id: "p", arguments: prepared });
	assert.deepEqual(args.scene!.beats[0]!.target, ["n_count"]);
	assert.equal((await tool.execute("p", args)).isError, undefined);
	assert.equal((await tool.execute("p2", args)).isError, true);
	assert.equal((await concludeTool(gate).execute("c", {
		outcome: "movedOn", verdict: "结束", rung: null, missClass: null, retest: false,
	})).isError, undefined);
	assert.equal(gate.problemActive, false);
});

it("hold stays on the same beat and writes exactly one learner line and one character line", async () => {
	const f = fixture([{ text: "¿Cuántos son?", beatStatus: "hold" }]);
	const result = await f.run(f.chat.id, f.request);
	assert.equal(result.activeBeat, "people");
	assert.equal(result.finished, false);
	assert.equal(result.lines.length, 2);
	assert.equal(f.calls.length, 1);
	assert.equal(chatStore.getChat(f.chat.id)!.messages.length, 4);
	assert.equal(isTurnRunning(f.chat.id), false);
});

it("advance crosses characters with an extra opening; final advance finishes without concluding the problem", async () => {
	const f = fixture([
		{ text: "Pasen, por favor.", beatStatus: "advance" }, { text: "¿Qué quieren beber?", beatStatus: "advance" },
		{ text: "Enseguida.", beatStatus: "advance" },
	]);
	const first = await f.run(f.chat.id, f.request);
	assert.equal(first.lines.length, 3);
	assert.equal(first.lines[2]!.beatStatus, "hold", "an opening never completes the next demand");
	assert.equal(first.activeBeat, "drink");
	assert.deepEqual(first.goalsDone, [true, false]);
	assert.equal(f.calls[1]!.character.id, "waiter");
	assert.equal(f.calls[1]!.opening, true);
	assert.equal(f.calls[1]!.lines.at(-1)!.speaker, "host");
	const last = await f.run(f.chat.id, { ...f.request, clientRequestId: "r2", text: "Agua, por favor" });
	assert.equal(last.finished, true);
	assert.equal(last.activeBeat, null);
	assert.deepEqual(last.goalsDone, [true, true]);
	assert.equal(last.lines.at(-1)!.beatStatus, "done");
	assert.equal(activeProblemOf(chatStore.getChat(f.chat.id)!.messages)!.toolCallId, "scene_p");
	await assert.rejects(f.run(f.chat.id, { ...f.request, clientRequestId: "r3" }), { status: 409 });
});

it("same-character advance needs just one model call and leaves the next beat answerable", async () => {
	const f = fixture([{ text: "Bien. ¿Qué quieren beber?", beatStatus: "advance" }]);
	const messages = scenePose();
	const pose = messages[0]!;
	if (pose.role !== "assistant" || pose.content[0]!.type !== "toolCall") throw new Error("fixture");
	pose.content[0]!.arguments.scene = {
		...sceneSpec, beats: sceneSpec.beats.map((beat) => ({ ...beat, speaker: "host" })),
	} as unknown as Parameters<typeof validateToolArguments>[1]["arguments"];
	chatStore.saveMessages(f.chat.id, messages);
	const response = await f.run(f.chat.id, f.request);
	assert.equal(response.lines.length, 2);
	assert.equal(response.activeBeat, "drink");
	assert.equal(f.calls.length, 1);
	assert.equal(f.calls[0]!.nextBeat!.id, "drink");
});

for (const second of [false, true]) {
	it(`model failure on ${second ? "second" : "first"} character saves nothing and releases liveness`, async () => {
		const f = fixture(second
			? [{ text: "Pasen.", beatStatus: "advance" }, new Error("upstream failed")]
			: [new Error("upstream failed")]);
		const before = chatStore.getChat(f.chat.id)!;
		const response = await sceneTurnResponse(f.chat.id, new Request("http://test", {
			method: "POST", body: JSON.stringify(f.request),
		}), f.run);
		assert.equal(response.status, 502);
		assert.deepEqual(chatStore.getChat(f.chat.id), before);
		assert.equal(isTurnRunning(f.chat.id), false);
	});
}

it("same request id/payload retries return the saved result; a changed payload is 409", async () => {
	const f = fixture([{ text: "¿Cuántos?", beatStatus: "hold" }]);
	const first = await f.run(f.chat.id, f.request);
	const before = chatStore.getChat(f.chat.id)!;
	assert.deepEqual(await f.run(f.chat.id, { ...f.request }), first);
	assert.equal(f.calls.length, 1);
	assert.deepEqual(chatStore.getChat(f.chat.id), before);
	await assert.rejects(f.run(f.chat.id, { ...f.request, text: "Dos" }), { status: 409 });
	chatStore.saveMessages(f.chat.id, [...before.messages, ...toolPair("conclude", "end", { outcome: "movedOn" })]);
	assert.deepEqual(await f.run(f.chat.id, f.request), first, "a saved retry works after conclude");
});

it("two deliberate sends with different ids preserve identical learner text twice", async () => {
	const f = fixture([{ text: "¿Cuántos?", beatStatus: "hold" }, { text: "¿Dos?", beatStatus: "hold" }]);
	await f.run(f.chat.id, f.request);
	await f.run(f.chat.id, { ...f.request, clientRequestId: "r2" });
	assert.equal(f.calls.length, 2);
	const state = sceneStateOf(chatStore.getChat(f.chat.id)!.messages, "scene_p")!;
	assert.equal(state.lines.filter((line) => line.role === "learner").length, 2);
});

it("an in-flight character call conflicts with another turn; a compaction conflict never claims liveness", async () => {
	const f = fixture([]);
	let finish: (reply: CharacterReply) => void;
	const pending = new Promise<CharacterReply>((resolve) => { finish = resolve; });
	const run = createSceneTurnService({
		chatStore, begin: beginTurn, end: endTurn, compacting: () => false, character: () => () => pending,
	});
	const first = run(f.chat.id, f.request);
	await assert.rejects(run(f.chat.id, { ...f.request, clientRequestId: "r2" }), { status: 409 });
	assert.equal(chatStore.getChat(f.chat.id)!.messages.length, 2);
	finish!({ text: "¿Cuántos?", beatStatus: "hold" });
	await first;
	const compacting = createSceneTurnService({
		chatStore, begin: beginTurn, end: endTurn, compacting: () => true,
		character: () => async () => { throw new Error("must not call"); },
	});
	await assert.rejects(compacting(f.chat.id, { ...f.request, clientRequestId: "r3" }), { status: 409 });
	assert.equal(isTurnRunning(f.chat.id), false);
});

it("existing liveness, compaction, ordinary problems and missing contexts reject before calling a role", async () => {
	const f = fixture([]);
	beginTurn(f.chat.id);
	await assert.rejects(f.run(f.chat.id, f.request), { status: 409 });
	endTurn(f.chat.id);
	await assert.rejects(f.run("missing", f.request), { status: 404 });
	await assert.rejects(f.run(f.chat.id, { ...f.request, problemCallId: "stale" }), { status: 409 });
	assert.equal(f.calls.length, 0);
	const invalid = await sceneTurnResponse(f.chat.id, new Request("http://test", { method: "POST", body: "{}" }), f.run);
	assert.equal(invalid.status, 400);
});

it("coach/end are normal practice inputs scoped to an active scene; model projection labels channels and hints", () => {
	const messages = scenePose();
	const record = { kind: "practice", messages };
	for (const input of [
		{ type: "scene-coach", problemCallId: "scene_p", text: "怎么回答人数？" },
		{ type: "scene-end", problemCallId: "scene_p" },
	]) {
		const appends = inputAppends(record, parseChatInput(input));
		assert.equal(appends.length, 1);
		assert.equal(appends[0]!.role, "custom");
		assert.match(JSON.stringify(toLlmMessages(appends)), input.type === "scene-coach" ? /one hint rung/ : /Call conclude now/);
	}
	assert.throws(() => inputAppends(record, { type: "scene-end", problemCallId: "wrong" }), /no active scene/);
	const marker = newSceneLineMessage({
		problemCallId: "scene_p", role: "learner", text: "Cuatro", via: "speech", beat: "people",
		assessment: { pitchSimilarity: 75 },
	});
	const model = JSON.stringify(toLlmMessages([marker]));
	assert.match(model, /Learner \/ speech-recognition transcript/);
	assert.match(model, /recognition errors/);
	assert.match(model, /UNCALIBRATED.*NOT a score/);
	assert.match(JSON.stringify(toLlmMessages([newSceneLineMessage({
		problemCallId: "scene_p", role: "character", speaker: "host", text: "Hola", beat: "people",
	})])), /Character host/);
});

it("a character uses a fresh persona and exactly one model call with no grammar teaching or native-language switching", async () => {
	const faux = createFauxCore({});
	let calls = 0;
	faux.setResponses([() => { calls++; return fauxAssistantMessage([fauxText('{"text":"¿Cuántos son?","beatStatus":"hold"}')]); }]);
	const input: CharacterInput = {
		language: { target: "es", native: "zh-CN" }, spec: sceneSpec, character: sceneSpec.cast[0]!,
		beat: sceneSpec.beats[0]!, lines: sceneStateOf(scenePose(), "scene_p")!.lines, opening: false,
	};
	assert.match(characterSystemPrompt(input), /Speak only es \(Spanish\)/);
	assert.match(characterSystemPrompt(input), /Persona: A friendly host/);
	assert.match(characterSystemPrompt(input), /Do not teach grammar/);
	assert.deepEqual(await runSceneCharacter({ model: faux.getModel(), streamFn: faux.streamSimple }, input), {
		text: "¿Cuántos son?", beatStatus: "hold",
	});
	assert.equal(calls, 1);
});
