import assert from "node:assert/strict";
import { it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { sceneSpec } from "./helpers/scene.ts";
import { chatStore } from "../src/store/chats.ts";
import { createPracticeAgent } from "../src/agent/teacher-agent.ts";
import { handleChatRequest } from "../src/server/chat-handler.ts";
import { runningTurn } from "../src/server/turn-runs.ts";
import { createSceneTurnService } from "../src/server/scene.ts";
import { beginTurn, endTurn } from "../src/server/turn-liveness.ts";
import { sceneStateOf } from "../src/core/scene.ts";
import { activeProblemOf } from "../src/core/native-messages.ts";

process.env.OPENROUTER_API_KEY = "test-key-presence-gate";

it("pose → independent character turns → coach normal turn → end normal turn → conclude", async () => {
	const chat = chatStore.createChat("点餐", "practice", { target: "es", native: "zh-CN" });
	chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
	const faux = createFauxCore({});
	const contexts: string[] = [];
	const pose = { statement: "完成点餐", mode: "scene", scene: sceneSpec, modelSolution: "Somos cuatro. Agua, por favor." };
	const conclude = { outcome: "solvedWithHints", verdict: "你说了 Somos cuatro 和 Agua，提示后完成。", rung: "R1", missClass: "cue", retest: true };
	faux.setResponses([
		(context) => { contexts.push(JSON.stringify(context)); return fauxAssistantMessage([
			fauxToolCall("problem", pose as unknown as Parameters<typeof fauxToolCall>[1], { id: "scene_p" }),
		], { stopReason: "toolUse" }); },
		(context) => { contexts.push(JSON.stringify(context)); return fauxAssistantMessage([fauxText("R1：对方想知道你们一共几位。")]); },
		(context) => { contexts.push(JSON.stringify(context)); return fauxAssistantMessage([
			fauxToolCall("conclude", conclude, { id: "scene_conclude" }),
		], { stopReason: "toolUse" }); },
		() => fauxAssistantMessage([fauxText("人数和点饮料都表达清楚了。")]),
	]);
	const factory: Parameters<typeof handleChatRequest>[1] = (opts) => createPracticeAgent({
		chatId: chat.id, chatStore, graphNodes: () => [{ id: "n_count", name: "Counting" }, { id: "n_order", name: "Ordering" }],
	}, { ...opts, engine: { model: faux.getModel(), streamFn: faux.streamSimple } });
	const turn = async (input: object) => {
		const response = await handleChatRequest(new Request("http://test/api/chat", {
			method: "POST", body: JSON.stringify({ chatId: chat.id, input }),
		}), factory);
		assert.equal(response.status, 200, await response.clone().text());
		const running = runningTurn(chat.id);
		if (running) await new Response(running.subscribe()).text();
	};
	await turn({ type: "text", text: "开始餐馆情景" });
	assert.equal(activeProblemOf(chatStore.getChat(chat.id)!.messages)!.toolCallId, "scene_p");
	let calls = 0;
	const sceneTurn = createSceneTurnService({
		chatStore, begin: beginTurn, end: endTurn, compacting: () => false,
		character: () => async (input) => {
			calls++;
			return { text: input.opening ? "¿Qué quieren beber?" : "Claro.", beatStatus: input.opening ? "hold" : "advance" };
		},
	});
	await turn({ type: "scene-coach", problemCallId: "scene_p", text: "人数怎么回答？" });
	assert.match(contexts[1]!, /SCENE COACH/);
	assert.equal(calls, 0);
	const send = (text: string, clientRequestId: string) => sceneTurn(chat.id, {
		problemCallId: "scene_p", text, clientRequestId, via: "speech",
	});
	await send("Somos cuatro", "r1");
	assert.equal(contexts.length, 2, "characters never run the practice agent");
	await send("Agua, por favor", "r2");
	await turn({ type: "scene-end", problemCallId: "scene_p" });
	const final = chatStore.getChat(chat.id)!;
	assert.equal(activeProblemOf(final.messages), null);
	assert.equal(sceneStateOf(final.messages, "scene_p")!.concluded, true);
	assert.match(contexts[2]!, /SCENE END/);
	assert.match(contexts[2]!, /Somos cuatro/);
	assert.match(contexts[2]!, /speech-recognition transcript/);
	assert.match(contexts[0]!, /Target language: es/);
});
