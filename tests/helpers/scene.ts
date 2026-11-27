import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { SceneSpec } from "../../src/core/contracts/language.ts";
import type { LhMessage } from "../../src/core/native-messages.ts";

export const sceneSpec: SceneSpec = {
	setting: "在餐馆点餐", learnerRole: "客人", goals: ["告知人数", "点饮料"],
	cast: [
		{ id: "host", name: "Ana", persona: "A friendly host" },
		{ id: "waiter", name: "Luis", persona: "A busy waiter" },
	],
	beats: [
		{ id: "people", speaker: "host", intent: "Seat the party", demand: "Say how many people", goal: 0, target: ["n_count"] },
		{ id: "drink", speaker: "waiter", intent: "Take drinks", demand: "Order water", goal: 1, target: ["n_order"] },
	],
	opening: { speaker: "host", text: "¿Cuántos son?" },
};

export function toolPair(name: string, id: string, args: object, timestamp = 1): LhMessage[] {
	return [
		{ ...fauxAssistantMessage([fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1], { id })]), id: `assistant_${id}`, timestamp },
		{ id: `result_${id}`, role: "toolResult", toolCallId: id, toolName: name, content: [], isError: false, timestamp },
	];
}

export function scenePose(): LhMessage[] {
	return toolPair("problem", "scene_p", {
		statement: "在餐馆完成点餐", mode: "scene", scene: sceneSpec,
		modelSolution: "Somos cuatro. Agua, por favor.",
	});
}

