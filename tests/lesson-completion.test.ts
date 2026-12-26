import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createT } from "../lib/i18n/translate.ts";
import { isLessonCompleted, isPlanCompleteLh, isPracticeCompleted, lessonExtractionChunkTokens, type ChatListItem, type ChatRecord, type PlanTree } from "../src/core";
import { planTodayActions } from "../src/core/time-budget-router.ts";
import { sessionToContinue } from "../components/today-panel.tsx";
import { completedLessonCount, sessionMeta } from "../components/sidebar.tsx";
import { zhMain } from "../lib/i18n/main.ts";
import { newAnswerResult, type LhMessage } from "../src/core/native-messages.ts";

const { chatStore } = await import("../src/store/chats.ts");

const tree = (count: number): PlanTree => ({
	nodes: Array.from({ length: count }, (_, index) => ({ id: `node-${index + 1}`, title: `节点 ${index + 1}` })),
	edges: [],
	version: 1,
});

function teachingQuestion(nodeId: string, callId = `call-${nodeId}`): LhMessage {
	return {
		id: `assistant-${callId}`,
		role: "assistant",
		content: [{ type: "toolCall", id: callId, name: "quiz", arguments: {
			question: "检查",
			options: [{ label: "知道", value: "知道" }, { label: "不知道", value: "不知道" }],
			correctAnswer: "知道",
			explanation: "完成检查",
			type: "check",
			nodeId,
		} }],
		api: "faux",
		provider: "test",
		model: "test-model",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
		timestamp: Date.now(),
	} as LhMessage;
}

function completedRecord(count: number, answered = true): ChatRecord {
	const plan = tree(count);
	const messages = plan.nodes.flatMap((node, index) => {
		const call = teachingQuestion(node.id);
		const shouldAnswer = answered || index < plan.nodes.length - 1;
		return shouldAnswer ? [call, newAnswerResult((call.content[0] as { id: string }).id, "quiz", { response: "知道" })] : [call];
	});
	return {
		id: "lesson",
		title: "测试课",
		createdAt: new Date(0).toISOString(),
		updatedAt: new Date().toISOString(),
		messages,
		tree: plan,
	};
}

function listItem(overrides: Partial<ChatListItem> = {}): ChatListItem {
	return {
		id: "chat",
		title: "测试课",
		createdAt: "2026-12-21T00:00:00Z",
		updatedAt: "2026-12-21T00:00:00Z",
		kind: "teach",
		messageCount: 2,
		phase: "teach",
		pendingQuestion: false,
		pendingProblem: false,
		busy: false,
		compacting: false,
		...overrides,
	};
}

describe("ZX-M64a 讲课完成收尾", () => {
	it("按计划节点调用判定完成，覆盖 30/30、9/9、7/7，并排除空计划、未答题和练习", () => {
		for (const count of [30, 9, 7]) {
			const record = completedRecord(count);
			assert.equal(isPlanCompleteLh(record.tree!, record.messages), true, `${count}/${count}`);
			assert.equal(isLessonCompleted(record), true, `${count}/${count} completed`);
		}
		assert.equal(isLessonCompleted(completedRecord(3, false)), false, "还有未答题时不能收尾");
		assert.equal(isLessonCompleted({ ...completedRecord(3), kind: "practice" }), false, "练习不进入讲课收尾");
		assert.equal(isPlanCompleteLh({ ...tree(0) }, []), false, "空计划不能完成");
	});

	it("ChatSummary 暴露派生 completed，旧盘记录不写入这个字段", () => {
		const record = completedRecord(3);
		const chat = chatStore.createChat("summary completion");
		chatStore.saveTree(chat.id, record.tree!);
		chatStore.saveMessages(chat.id, record.messages);
		const summary = chatStore.listChats().find((item) => item.id === chat.id);
		assert.equal(summary?.completed, true);
		assert.equal("completed" in chatStore.getChat(chat.id)!, false);
	});

	it("首页继续入口和时间胶囊都会跳过已学完会话", () => {
		const completed = listItem({ id: "done", completed: true, pendingQuestion: true, updatedAt: "2026-12-21T12:00:00Z" });
		const unfinished = listItem({ id: "open", completed: false, pendingQuestion: true, updatedAt: "2026-12-21T10:00:00Z" });
		assert.equal(sessionToContinue([completed, unfinished])?.id, "open");
		const routed = planTodayActions({ budgetMinutes: 5, pendingSessions: [completed] });
		assert.notEqual(routed.primary?.kind, "resume");
	});

	it("只有第一次跨入完成状态才绕过抽取字数门槛，重复回合不重复强制抽取", () => {
		assert.equal(lessonExtractionChunkTokens(false, true, 8), 1);
		assert.equal(lessonExtractionChunkTokens(true, true, 8), 8);
		assert.equal(lessonExtractionChunkTokens(false, false, 8), 8);
	});

	it("收尾条文案、轻复习路径和侧边栏已学完文案保持一致", () => {
		assert.equal(zhMain["main.lessonCompletedBanner"], "本课已全部学完 · 知识点已自动入图谱");
		assert.equal(zhMain["main.archiveCompletedLesson"], "归档收好");
		assert.equal(zhMain["main.goQuickReview"], "去轻复习");
		assert.equal(zhMain["main.returnHome"], "回首页");
		assert.equal(sessionMeta(listItem({ completed: true, pendingQuestion: true }), createT("zh-CN")), "已学完");
		assert.equal(sessionMeta(listItem({ completed: true, pendingQuestion: true }), createT("en")), "Completed");
		assert.equal(completedLessonCount([
			listItem({ id: "done" , completed: true }),
			listItem({ id: "practice", kind: "practice", completed: true }),
			listItem({ id: "archived", completed: true, archivedAt: "2026-12-21T01:00:00Z" }),
			listItem({ id: "trash", completed: true, trashedAt: "2026-12-21T01:00:00Z" }),
		]), 1);
	});

	it("专项练习在收束且无待答题时判定 practiceCompleted，首页跳过且侧边栏标已学完", () => {
		const mkAsst = (id: string, content: LhMessage["content"], stopReason = "stop"): LhMessage => ({
			id, role: "assistant", content, api: "faux", provider: "test", model: "test-model",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason, timestamp: Date.now(),
		} as LhMessage);
		const mkRes = (id: string, toolName: string): LhMessage => ({
			id: `r-${id}`, role: "toolResult", toolCallId: id, toolName, content: [], isError: false, timestamp: Date.now(),
		} as LhMessage);
		const baseMsgs: LhMessage[] = [
			mkAsst("a1", [{ type: "toolCall", id: "p1", name: "problem", arguments: { statement: "题1", mode: "recall", target: ["n1"], modelSolution: "解1" } }], "toolUse"),
			mkRes("p1", "problem"),
			mkAsst("a2", [{ type: "toolCall", id: "c1", name: "conclude", arguments: { outcome: "solved", rung: null, missClass: null } }], "toolUse"),
			mkRes("c1", "conclude"),
		];
		assert.equal(isPracticeCompleted({ kind: "practice", messages: baseMsgs }), false, "未点下一题前不算收束");
		const withNext: LhMessage[] = [
			...baseMsgs,
			{ id: "nx1", role: "custom", customType: "practice-next", content: "[NEXT PROBLEM]", display: false, timestamp: Date.now() } as LhMessage,
			mkAsst("a3", [{ type: "text", text: "本次专项练习到此完整收束，不再加题。" }], "stop"),
		];
		assert.equal(isPracticeCompleted({ kind: "practice", messages: withNext }), true, "点下一题后老师纯文本收束应判 practiceCompleted");
		assert.equal(isPracticeCompleted({ kind: "teach", messages: withNext }), false, "非 practice 会话不命中");
		const posedAgain: LhMessage[] = [
			...baseMsgs,
			{ id: "nx2", role: "custom", customType: "practice-next", content: "[NEXT PROBLEM]", display: false, timestamp: Date.now() } as LhMessage,
			mkAsst("a4", [{ type: "toolCall", id: "p2", name: "problem", arguments: { statement: "题2", mode: "recall", target: ["n2"], modelSolution: "解2" } }], "toolUse"),
			mkRes("p2", "problem"),
		];
		assert.equal(isPracticeCompleted({ kind: "practice", messages: posedAgain }), false, "点下一题后又出新题不算收束");
		const donePractice = listItem({ id: "eyring", kind: "practice", practiceCompleted: true });
		assert.equal(sessionMeta(donePractice, createT("zh-CN")), "已学完");
		assert.equal(sessionToContinue([donePractice]), null);
		assert.equal(completedLessonCount([
			listItem({ id: "done", completed: true }),
			donePractice,
			listItem({ id: "practice-false", kind: "practice", completed: true }),
		]), 2);
	});
});
