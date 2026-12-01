import type { SceneState } from "@/src/core";
import type { SceneConclusion } from "@/components/language/scene-recap";

/** Synthetic data for render tests and isolated screenshot sessions. */
export const sceneFixture: SceneState = {
	problemCallId: "scene-restaurant-fixture",
	spec: {
		setting: "傍晚，你和朋友走进成都的一家小餐馆。店里有点忙，你们想找张安静的桌子。",
		learnerRole: "带朋友来吃晚饭的客人",
		goals: ["告诉服务员一共有几个人", "问清楚菜辣不辣，点一道大家都能吃的菜"],
		cast: [
			{ id: "waiter", name: "小林", gender: "f", persona: "HIDDEN_PERSONA_WAITER" },
			{ id: "chef", name: "陈师傅", gender: "m", persona: "HIDDEN_PERSONA_CHEF" },
		],
		beats: [
			{ id: "table", speaker: "waiter", intent: "HIDDEN_INTENT_TABLE", demand: "HIDDEN_DEMAND_TABLE", expected: "HIDDEN_EXPECTED_TABLE", goal: 0 },
			{ id: "dish", speaker: "chef", intent: "HIDDEN_INTENT_DISH", demand: "HIDDEN_DEMAND_DISH", expected: "HIDDEN_EXPECTED_DISH", goal: 1 },
		],
		opening: { speaker: "waiter", text: "你好，欢迎光临！请问几位？" },
	},
	lines: [
		{ problemCallId: "scene-restaurant-fixture", role: "character", speaker: "waiter", text: "你好，欢迎光临！请问几位？", beat: "table" },
		{ problemCallId: "scene-restaurant-fixture", role: "learner", text: "我们三位，想坐安静一点的地方。", via: "speech", beat: "table" },
		{ problemCallId: "scene-restaurant-fixture", role: "character", speaker: "waiter", text: "好的，这边请。今天的宫保鸡丁很受欢迎。", beat: "table", beatStatus: "advance" },
		{ problemCallId: "scene-restaurant-fixture", role: "character", speaker: "chef", text: "你们能吃辣吗？这道菜可以做微辣的。", beat: "dish", beatStatus: "hold" },
	],
	activeBeat: "dish",
	goalsDone: [true, false],
	finished: false,
	concluded: false,
};

export const sceneFinishedFixture: SceneState = {
	...sceneFixture,
	lines: [...sceneFixture.lines,
		{ problemCallId: sceneFixture.problemCallId, role: "learner", text: "我们吃不太辣。可以少放一点辣椒吗？", via: "speech", beat: "dish" },
		{ problemCallId: sceneFixture.problemCallId, role: "character", speaker: "chef", text: "当然可以，给你们做微辣的。", beat: "dish", beatStatus: "done" },
	],
	activeBeat: null,
	goalsDone: [true, true],
	finished: true,
	concluded: true,
};

export const sceneConclusionFixture: SceneConclusion = {
	verdict: [
		"你说清了人数，也问到了辣度。服务员换了说法后，你仍然接住了问题。最后一句的词序需要调整。",
		"你说的是“我们吃不太辣。”，可以这样说：",
		"```say\n我们不太能吃辣。 | Wǒmen bú tài néng chī là. | We can’t really eat spicy food.\n```",
		"这里说的是承受辣味的能力，用“不太能 + 动词”。把“不太”放在“能”前面，才是否定这种能力。",
	].join("\n\n"),
	modelSolution: [
		"```say", "@小林", "请问几位？ | Qǐngwèn jǐ wèi? | How many people?", "```",
		"```say", "我们三位，想坐安静一点的地方。 | Wǒmen sān wèi. | A quiet table for three, please.", "```",
		"```say", "@陈师傅", "你们能吃辣吗？ | Nǐmen néng chī là ma? | Can you eat spicy food?", "```",
		"```say", "我们不太能吃辣，可以少放一点辣椒吗？ | Wǒmen bú tài néng chī là. | Could you use less chilli?", "```",
	].join("\n"),
};

export const sceneCoachFixture = [{
	id: "coach-hint-fixture",
	question: "怎么问这道菜能不能做得不那么辣？",
	text: "先想想你需要对方改变什么。你想让厨师少放一种东西，可以从“可以少放……”开口。",
}];
