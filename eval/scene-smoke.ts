/** Real Magpie integration smoke, isolated under .scratch; no Next server or build. */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { SceneTurnResponse } from "../src/core/contracts/language.ts";
import type { UserSettings } from "../src/core/settings.ts";

const output = path.resolve(".scratch", `scene-smoke-${Date.now()}`);
const data = path.join(output, "data");
fs.mkdirSync(data, { recursive: true });
const donor = JSON.parse(fs.readFileSync(".scratch/data/settings.json", "utf8")) as UserSettings;
const binding = {
	version: 1, id: randomUUID().replaceAll("-", ""), baseUrl: "http://127.0.0.1:3425/v1", authMode: "keyless",
};
const settings: UserSettings = {
	version: 1, claudeCode: { enabled: false }, graph: { enabled: false },
	models: {
		strong: { model: { provider: "custom", id: "group/smart-split" }, thinkingLevel: "low" },
		cheap: { model: { provider: "custom", id: "auto/deepseek-v4.1-flash" }, thinkingLevel: "low" },
	},
	customProvider: {
		...donor.customProvider!, credentialBindingId: binding.id,
		models: donor.customProvider!.models!.filter((model) =>
			["group/smart-split", "auto/deepseek-v4.1-flash"].includes(model.id)),
	},
};
fs.writeFileSync(path.join(data, "settings.json"), JSON.stringify(settings, null, 2));
process.env.LH_DATA_DIR = data;
process.env.LH_AUTH_FILE = path.join(output, "auth.json");
process.env.LH_IGNORE_ENV_KEYS = "1";
fs.writeFileSync(process.env.LH_AUTH_FILE, JSON.stringify({ __learnharness_custom_provider_binding: JSON.stringify(binding) }));

const { stores } = await import("../src/server/stores.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { runSceneTurn } = await import("../src/server/scene.ts");
const { activeProblemOf, newGraphContextMessage } = await import("../src/core/native-messages.ts");
const { sceneStateOf } = await import("../src/core/scene.ts");
const { sessionMarkdown } = await import("../src/core/session-markdown.ts");

const chat = stores.chatStore.createChat("餐馆里的临时变更", "practice", { target: "es", native: "zh-CN" });
stores.chatStore.saveSettings(chat.id, {
	model: { provider: "custom", id: "group/smart-split" }, thinkingLevel: "low",
});
const picks = [
	{ id: "n_count", name: "人数", statement: "西班牙语用 somos + 数量说明同行人数。" },
	{ id: "n_order", name: "礼貌点单", statement: "西班牙语可用 quiero + 食物和 por favor 礼貌点单。" },
	{ id: "n_change", name: "替换选择", statement: "原选择缺货时可以用 entonces + 新请求做替换。" },
];
for (const pick of picks) stores.graphStore.appendNode({
	...pick, aliases: [], createdAt: new Date().toISOString(), provenance: [{ chatId: chat.id, messageId: "seed" }],
});
stores.chatStore.saveMessages(chat.id, [newGraphContextMessage(picks, [])]);
console.log(`OUTPUT ${output}`);
console.log(`CHAT ${chat.id}`);

async function turn(input: object) {
	const ack = await handleChatRequest(new Request("http://127.0.0.1/api/chat", {
		method: "POST", body: JSON.stringify({ chatId: chat.id, input }),
	}));
	if (!ack.ok) throw new Error(`Practice admission ${ack.status}: ${await ack.text()}`);
	const running = runningTurn(chat.id);
	if (running) await new Response(running.subscribe()).text();
	const record = stores.chatStore.getChat(chat.id)!;
	fs.writeFileSync(path.join(output, "record.json"), JSON.stringify(record, null, 2));
	console.log(`PRACTICE ${String((input as { type: string }).type)} settled: ${record.messages.length} messages`);
}

try {
	await turn({
		type: "text",
		text: "我已独立掌握上面三条生成规则，也练过 worked 和 completion。现在直接出一道 mode=scene 的餐馆独立练习。" +
			"情景用西班牙语，有接待员和服务员两个人，安排恰好三个 beats：说明四位、点一杯水、缺货后换成咖啡。" +
			"每个 beat 写 expected 和 target，设定与目标用中文。请用 problem 提交完整 scene 和 modelSolution，然后等我开口。",
	});
	const active = activeProblemOf(stores.chatStore.getChat(chat.id)!.messages)!;
	if (active === null) throw new Error("Real practitioner did not pose a problem");
	const initial = sceneStateOf(stores.chatStore.getChat(chat.id)!.messages, active.toolCallId);
	if (initial === null) throw new Error("Real practitioner did not pose a scene");
	fs.writeFileSync(path.join(output, "problem.json"), JSON.stringify(active.input, null, 2));
	const responses: SceneTurnResponse[] = [];
	const send = async (text: string) => {
		const result = await runSceneTurn(chat.id, {
			problemCallId: active.toolCallId, text, via: "typed", clientRequestId: randomUUID(),
		});
		responses.push(result);
		console.log(`SCENE ${text} -> ${result.lines.slice(1).map((line) => line.text).join(" / ")} [${result.activeBeat}]`);
	};
	await send("No entiendo.");
	await turn({ type: "scene-coach", problemCallId: active.toolCallId, text: "给我一级提示，现在对方需要我说什么？" });
	for (let i = 0; i < 8; i++) {
		const state = sceneStateOf(stores.chatStore.getChat(chat.id)!.messages, active.toolCallId)!;
		if (state.finished) break;
		const beat = state.spec.beats.find((item) => item.id === state.activeBeat)!;
		await send(beat.expected!);
	}
	await turn({ type: "scene-end", problemCallId: active.toolCallId });
	const final = stores.chatStore.getChat(chat.id)!;
	const state = sceneStateOf(final.messages, active.toolCallId)!;
	const result = {
		chatId: chat.id, models: { practice: "group/smart-split", characters: "auto/deepseek-v4.1-flash" },
		learnerLines: state.lines.filter((line) => line.role === "learner").length,
		finished: state.finished, concluded: state.concluded, goalsDone: state.goalsDone, responses,
	};
	fs.writeFileSync(path.join(output, "result.json"), JSON.stringify(result, null, 2));
	console.log(`RESULT ${JSON.stringify({ ...result, responses: undefined })}`);
	if (!state.finished || !state.concluded || result.learnerLines < 3) {
		throw new Error("Real scene smoke did not reach acceptance criteria");
	}
} finally {
	const record = stores.chatStore.getChat(chat.id)!;
	fs.writeFileSync(path.join(output, "record.json"), JSON.stringify(record, null, 2));
	fs.writeFileSync(path.join(output, "transcript.md"), sessionMarkdown(record.messages, { title: record.title }));
}
