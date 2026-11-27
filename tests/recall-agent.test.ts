import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";
import { createRecallTool } from "../src/agent/tools/recall.ts";
import { createPracticeAgent, createProberAgent, createTeacherAgent, composeInstructions } from "../src/agent/teacher-agent.ts";
import { createProberTools } from "../src/agent/tools.ts";
import { recallContextAppends, recallContextMarker, weakPrerequisites, type RecallContextPorts } from "../src/server/recall-context.ts";
import { persistTurn } from "../src/server/turn-service.ts";
import { handleChatInput } from "../src/server/chat-handler.ts";
import { runningTurn } from "../src/server/turn-runs.ts";
import { chatStore } from "../src/store/chats.ts";
import { jobStore } from "../src/store/jobs.ts";
import {
	newUserMessage, newAnswerResult, toLlmMessages, pendingQuestionOf, malformedQuestionsOf, nativeInputCause,
	type LhMessage,
} from "../src/core/native-messages.ts";
import { projectView } from "../src/core/view.ts";
import { findPendingToolCall } from "../src/core/pending.ts";
import { parseQuestionInput } from "../src/core/tool-parts.ts";
import { sessionMarkdown } from "../src/core/session-markdown.ts";
import { serializeForSummary } from "../src/core/compaction.ts";
import { dismissedAnswer, type QuestionAnswerData } from "../src/core/question-core.ts";
import { questionLacksDeliveredProse } from "../src/agent/narration-guard.ts";
import { reviewSnapshot, type ReviewItem } from "../src/core/review.ts";
import type { ChatRecord, GraphNode } from "../src/core/contracts.ts";
import type { RecallResult } from "../src/core/recall.ts";

const now = "2026-11-10T12:00:00.000Z";
const source: RecallResult = {
	kind: "source", id: "source-1", title: "Epoxy notes", snippet: "交联影响收缩和玻璃化转变温度 Tg。",
	location: { filePath: "G:/notes/epoxy.md", page: 3, heading: "Crosslinking" }, score: 3,
	reasons: [{ code: "match", detail: "Matches crosslinking and Tg." }],
};
const node = (id: string): GraphNode => ({
	id, name: id, statement: `${id} statement`, aliases: [], createdAt: now,
	provenance: [{ chatId: "epoxy", messageId: "old-1" }],
});
const nodes = [node("crosslink"), node("shrinkage")];
const chains = [{ id: "chain-1", premises: ["crosslink"], conclusion: "shrinkage", provenance: [], createdAt: now }];
const match: RecallResult = {
	kind: "proposition", id: "shrinkage", title: "Shrinkage", snippet: "Network formation causes shrinkage.", score: 2,
	reasons: [{ code: "match", detail: "The checked question concerns shrinkage." }],
};

function record(messages: LhMessage[] = []): ChatRecord {
	return { id: "recall-fixture", title: "Learn epoxy", createdAt: now, updatedAt: now, messages };
}

function assistant(name: string, id: string, args: JsonObject): LhMessage {
	return { ...fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" }), id: `msg-${id}` };
}

function result(name: string, id: string, details: JsonValue): LhMessage {
	return {
		role: "toolResult", toolName: name, toolCallId: id, details, content: [{ type: "text", text: "Recorded" }],
		isError: false, timestamp: Date.parse(now), id: `result-${id}`,
	};
}

function ports(search: RecallContextPorts["search"] = async () => [source]): RecallContextPorts {
	return {
		search, nodes: () => nodes, chains: () => chains,
		review: () => reviewSnapshot(nodes, [], Date.parse(now)), independentSuccesses: () => new Set(),
	};
}

describe("recall agent tool", () => {
	it("passes query and limit through the injected callback and bounds text without losing reasons or locations", async () => {
		const calls: Array<[string, number | undefined]> = [];
		const tool = createRecallTool(async (query, limit) => {
			calls.push([query, limit]);
			return [{ ...source, snippet: "x".repeat(2000) }, source, source];
		});
		const output = await tool.execute("search-1", { query: "交联 Tg", limit: 2 });
		assert.deepEqual(calls, [["交联 Tg", 2]]);
		assert.equal(output.details.recallResults.length, 2);
		assert.equal(output.details.recallResults[0]!.snippet.length, 1200);
		assert.deepEqual(output.details.recallResults[0]!.location, source.location);
		assert.deepEqual(output.details.recallResults[0]!.reasons, source.reasons);
		assert.equal(output.terminate, undefined);
	});

	it("defaults to six results", async () => {
		let requested = 0;
		await createRecallTool(async (_query, limit) => { requested = limit!; return []; }).execute("search", { query: "Tg" });
		assert.equal(requested, 6);
	});

	it("keeps the prober's free answer assessment as explain without colliding with retrieval", () => {
		const chat = chatStore.createChat("Recall prober registry");
		const tools = createProberTools({ chatId: chat.id, chatStore, jobStore, spawn: () => {}, deliver: () => {} }, { explain: true });
		assert.equal(tools.explain!.name, "explain");
		assert.equal("nodeId" in tools.explain!.parameters.properties, false);
		assert.equal("recall" in tools, false);
	});

	for (const kind of ["prober", "teacher", "practice"] as const) {
		it(`${kind} exposes retrieval and continues to the next model request after it`, async () => {
			const chat = chatStore.createChat(`Recall ${kind}`, kind === "practice" ? "practice" : undefined);
			const faux = createFauxCore({});
			let secondRequest = false;
			faux.setResponses([
				(context) => {
					assert.match(JSON.stringify(context.messages), /\[Recall context\]/);
					assert.match(JSON.stringify(context.messages), /G:\/notes\/epoxy.md, page 3/);
					return fauxAssistantMessage([fauxToolCall("recall", { query: "crosslink", limit: 1 }, { id: "search" })],
						{ stopReason: "toolUse" });
				},
				(context) => {
					secondRequest = true;
					assert.match(JSON.stringify(context.messages), /Matches crosslinking and Tg/);
					return fauxAssistantMessage([fauxText("We can connect this to your earlier notes.")]);
				},
			]);
			const opts = {
				engine: { model: faux.getModel(), streamFn: faux.streamSimple },
				messages: [newUserMessage("Learn epoxy"), recallContextMarker([source], "prober", "entry:prober")],
				recall: async () => [source],
			};
			const ctx = { chatId: chat.id, chatStore, jobStore, spawn: () => {}, deliver: () => {} };
			chatStore.saveMessages(chat.id, opts.messages);
			const agent = kind === "prober" ? createProberAgent(ctx, opts)
				: kind === "teacher" ? createTeacherAgent(ctx, opts) : createPracticeAgent(ctx, opts);
			assert.equal(agent.state.tools.filter((tool) => tool.name === "recall").length, 1);
			await agent.continue();
			assert.equal(secondRequest, true);
			const turnMessages = agent.state.messages.filter((message) => message.role !== "system");
			const saved = persistTurn(chatStore, chat.id, 2, turnMessages, false);
			assert.ok(saved.some((message) => message.role === "toolResult" && message.toolName === "recall"),
				"retrieval result must survive persistence, unlike question placeholders");
			const persisted = chatStore.getChat(chat.id)!;
			assert.equal(persisted.messages.filter((message) => message.role === "custom" &&
				message.customType === "graph-context" && "recallResults" in (message.details as object)).length, 1,
				"the saved record must contain exactly one recall marker");
		});
	}

	it("includes the concise shared recall instructions in all three prompt compositions", () => {
		for (const kind of ["prober", "teacher", "practice"] as const) {
			assert.match(composeInstructions(kind), /`recall\(query, limit\?\)` retrieves/);
			assert.match(composeInstructions(kind), /Free-recall assessment uses `explain`/);
			assert.doesNotMatch(composeInstructions(kind), /`recall`(?:\/`explain`)? for free recall/);
		}
	});

	it("projects a real native retrieval result without a question dock, malformed quiz, or learner-answer cause", async () => {
		const output = await createRecallTool(async () => [source]).execute("retrieval", { query: "Tg" });
		const call = assistant("recall", "retrieval", { query: "Tg" });
		const answer: LhMessage = {
			role: "toolResult", toolName: "recall", toolCallId: "retrieval", content: output.content,
			details: JSON.parse(JSON.stringify(output.details)) as JsonValue,
			isError: false, timestamp: Date.parse(now), id: "retrieval-result",
		};
		const messages = [call, answer];
		const view = projectView(messages);
		const part = view.flatMap((message) => message.parts).find((candidate) => candidate.type === "tool-recall")!;
		assert.equal(part.state, "output-available");
		assert.equal(part.sourceMessageId, undefined);
		assert.deepEqual(part.output, output.details);
		assert.equal(pendingQuestionOf(messages), null);
		assert.equal(pendingQuestionOf([call]), null);
		assert.deepEqual(malformedQuestionsOf([call]), []);
		assert.equal(findPendingToolCall(projectView([call])), null);
		assert.equal(findPendingToolCall(view), null);
		assert.equal(parseQuestionInput("recall", { query: "Tg" }), undefined);
		assert.equal(nativeInputCause(answer, [call]), "neutral");
		assert.doesNotMatch(sessionMarkdown(messages), /\*\*Q:\*\*|no question text/);
		assert.match(serializeForSummary(messages), /Matches crosslinking and Tg/);
		const live = projectView([call], {
			executions: new Map([["retrieval", { isError: false, output: output.details }]]),
			inFlight: true, streamingIds: new Set([call.id]),
		});
		assert.equal(live[0]!.parts.find((candidate) => candidate.type === "tool-recall")!.state, "output-available");
	});

	it("still reads and answers historical recall(question, correctAnswer) records", () => {
		const legacy = assistant("recall", "legacy", { question: "What is Tg?", correctAnswer: "Glass transition temperature." });
		assert.equal(pendingQuestionOf([legacy])!.tool, "recall");
		assert.ok(parseQuestionInput("recall", { question: "What is Tg?", correctAnswer: "Glass transition temperature." }));
		const answer = newAnswerResult("legacy", "recall", {
			kind: "explain", questionText: "What is Tg?", dontKnow: false, answers: [], text: "Glass transition", answeredAt: now,
		});
		assert.equal(pendingQuestionOf([legacy, answer]), null);
		assert.match(sessionMarkdown([legacy, answer]), /What is Tg/);
		assert.equal(projectView([legacy, answer])[0]!.parts.find((part) => part.type === "tool-recall")!.state, "output-available");
	});

	it("does not treat retrieval after narration as an undelivered question", () => {
		const message = fauxAssistantMessage([{
			type: "thinking", thinking: "Search first", thinkingSignature: Buffer.from("narration").toString("base64"),
		}]);
		assert.equal(questionLacksDeliveredProse(message, "recall", false, { query: "Tg" }), false);
		assert.equal(questionLacksDeliveredProse(message, "recall", false, { question: "Tg?", correctAnswer: "Temperature" }), true);
	});
});

describe("automatic recall context", () => {
	it("the real chat handler durably injects recall context before the model sees it and preserves the retrieval result", async () => {
		process.env.OPENROUTER_API_KEY ??= "recall-handler-offline-fixture";
		const chat = chatStore.createChat("Recall handler integration");
		chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
		const fauxPorts = ports();
		const faux = createFauxCore({});
		let modelCalls = 0;
		faux.setResponses([
			(context) => {
				modelCalls++;
				const persisted = chatStore.getChat(chat.id)!;
				const markers = persisted.messages.filter((message) => message.role === "custom" &&
					message.customType === "graph-context" && "recallResults" in (message.details as object));
				assert.equal(markers.length, 1, "recall context must be on disk before the model is called");
				assert.match(JSON.stringify(context.messages), /\[Recall context\]/);
				assert.match(JSON.stringify(context.messages), /G:\/notes\/epoxy.md, page 3/);
				return fauxAssistantMessage([fauxToolCall("recall", { query: "crosslink" }, { id: "handler-search" })],
					{ stopReason: "toolUse" });
			},
			(context) => {
				modelCalls++;
				assert.match(JSON.stringify(context.messages), /Matches crosslinking and Tg/);
				return fauxAssistantMessage([fauxText("We can use your earlier epoxy notes.")]);
			},
		]);
		const response = await handleChatInput(chat.id, { type: "text", text: "Learn epoxy crosslinking" },
			(opts) => createProberAgent({ chatId: chat.id, chatStore, jobStore, spawn: () => {}, deliver: () => {} }, {
				...opts, engine: { model: faux.getModel(), streamFn: faux.streamSimple }, recall: fauxPorts.search,
			}),
			undefined,
			(saved, appends) => recallContextAppends(saved, appends, fauxPorts),
		);
		assert.equal(response.status, 200);
		const turn = runningTurn(chat.id);
		if (turn) await new Response(turn.subscribe()).text();
		assert.equal(modelCalls, 2);
		const persisted = chatStore.getChat(chat.id)!;
		assert.equal(persisted.messages.filter((message) => message.role === "custom" &&
			message.customType === "graph-context" && "recallResults" in (message.details as object)).length, 1);
		assert.ok(persisted.messages.some((message) => message.role === "toolResult" && message.toolName === "recall"));
		assert.ok(persisted.messages.some((message) => message.role === "assistant" && message.content.some((block) =>
			block.type === "text" && block.text === "We can use your earlier epoxy notes.")));
	});

	it("injects the first six hits for initial probing and flattens exact source locations for the model", async () => {
		const queries: string[] = [];
		const markers = await recallContextAppends(record(), [newUserMessage("交联 收缩")], ports(async (query, limit) => {
			queries.push(query);
			assert.equal(limit, 6);
			return Array.from({ length: 8 }, (_, index) => ({ ...source, id: `source-${index}` }));
		}));
		assert.deepEqual(queries, ["交联 收缩"]);
		assert.equal(markers.length, 1);
		assert.equal(markers[0]!.customType, "graph-context");
		assert.equal((markers[0]!.details as { recallResults: RecallResult[] }).recallResults.length, 6);
		assert.match(JSON.stringify(toLlmMessages(markers)), /G:\/notes\/epoxy.md, page 3, Crosslinking/);
		assert.match(JSON.stringify(toLlmMessages(markers)), /Matches crosslinking and Tg/);
	});

	it("adds no meaningless marker for an empty fixture and never searches practice entry", async () => {
		assert.deepEqual(await recallContextAppends(record(), [], ports(async () => [])), []);
		let calls = 0;
		await recallContextAppends({ ...record(), kind: "practice" }, [], ports(async () => { calls++; return [source]; }));
		assert.equal(calls, 0);
	});

	it("persists a readable marker using the existing chat store, then skips the same entry", async () => {
		const chat = chatStore.createChat("Recall durable marker");
		const appends = [newUserMessage("Tg")];
		const markers = await recallContextAppends(chat, appends, ports());
		chatStore.saveMessages(chat.id, [...appends, ...markers]);
		const restored = chatStore.getChat(chat.id)!;
		assert.equal(restored.messages[1]!.role, "custom");
		assert.match(JSON.stringify(toLlmMessages(restored.messages)), /Tg/);
		assert.deepEqual(await recallContextAppends(restored, [], ports()), []);
	});

	it("injects again at the successful teacher handoff and includes the current plan node", async () => {
		const entry = recallContextMarker([source], "prober", "entry:prober");
		const messages = [
			newUserMessage("Epoxy"), entry,
			assistant("probe_done", "done", { assessment: { strands: [{ strand: "Cure", assessment: "Basic" }] } }),
			result("probe_done", "done", { ok: true }),
			assistant("quiz", "check", { type: "check", nodeId: "gel", question: "Gel?" }),
			result("quiz", "check", { correct: true }),
		];
		let query = "";
		const markers = await recallContextAppends({ ...record(messages), tree: {
			nodes: [{ id: "gel", title: "Gel point", summary: "Network connectivity" }], edges: [], version: 1,
		} }, [], ports(async (value) => { query = value; return [source]; }));
		assert.match(query, /Epoxy Gel point Network connectivity/);
		assert.equal((markers[0]!.details as { recallPhase: string }).recallPhase, "teacher");
	});

	it("finds weak direct prerequisites after a wrong check and does not repeat an already delivered attempt", async () => {
		const messages = [
			assistant("quiz", "wrong", { type: "check", question: "Why shrink?", nodeId: "shrink" }),
			result("quiz", "wrong", { correct: false }),
		];
		const markers = await recallContextAppends(record(messages), [], ports(async () => [match]));
		assert.equal(markers.length, 1);
		assert.match(markers[0]!.content, /These prerequisites may explain/);
		assert.match(markers[0]!.content, /crosslink/);
		assert.deepEqual(await recallContextAppends(record([...messages, ...markers]), [], ports(async () => [match])), []);
	});

	it("uses explicit practice targets after surrender and ignores worked examples", async () => {
		for (const mode of ["recall", "worked"]) {
			const messages = [
				assistant("problem", "pose", { mode, statement: "Predict shrinkage.", target: ["shrinkage"] }),
				result("problem", "pose", null),
				assistant("conclude", "give-up", { outcome: "surrendered", rung: null }), result("conclude", "give-up", null),
			];
			const markers = await recallContextAppends({ ...record(messages), kind: "practice" }, [], ports(async () => []));
			assert.equal(markers.length, mode === "worked" ? 0 : 1);
		}
	});

	it("a later correct answer prevents stale failure hints", async () => {
		const messages = [
			assistant("quiz", "old", { type: "check", question: "Old?" }), result("quiz", "old", { correct: false }),
			assistant("quiz", "new", { type: "check", question: "New?" }), result("quiz", "new", { correct: true }),
		];
		assert.deepEqual(await recallContextAppends(record(messages), [], ports(async () => [match])), []);
	});

	it("stops at the latest completed attempt, including processed failures, predictions, and worked examples", async () => {
		const old = [assistant("quiz", "old-wrong", { type: "check", question: "Old?" }),
			result("quiz", "old-wrong", { correct: false })];
		const recentCases = [
			[assistant("quiz", "predict", { type: "predict", question: "Predict?" }), result("quiz", "predict", { correct: false })],
			[assistant("quiz", "handled", { type: "check", question: "Handled?" }), result("quiz", "handled", { correct: false }),
				recallContextMarker([match], "prerequisite", "attempt:handled")],
			[assistant("problem", "worked", { mode: "worked", statement: "Example" }), result("problem", "worked", null),
				assistant("conclude", "worked-done", { outcome: "surrendered" }), result("conclude", "worked-done", null)],
		];
		for (const recent of recentCases) {
			assert.deepEqual(await recallContextAppends(record([...old, ...recent]), [], ports(async () => [match])), []);
		}
	});

	it("reads actual question answer details for wrong, unknown, and skipped checks, including explain", async () => {
		for (const tool of ["quiz", "explain"]) {
			const kind = tool === "quiz" ? "quiz" : "explain";
			const base: QuestionAnswerData = {
				kind, questionText: "Why shrink?", dontKnow: false, answers: [], answeredAt: now,
			};
			for (const details of [{ ...base, correct: false }, { ...base, dontKnow: true }, dismissedAnswer(kind, "Why shrink?")]) {
				const call = assistant(tool, "actual-answer", { type: "check", nodeId: "shrink", question: "Why shrink?" });
				const answer = newAnswerResult("actual-answer", tool, details);
				const markers = await recallContextAppends(record([call]), [answer], ports(async () => [match]));
				assert.equal(markers.length, 1);
			}
			const normalText = newAnswerResult("free-text", tool, { ...base, text: "A learner's ungraded explanation." });
			assert.deepEqual(await recallContextAppends(record([
				assistant(tool, "free-text", { type: "check", question: "Why shrink?" }), normalText,
			]), [], ports(async () => [match])), []);
		}
	});

	it("marks due/forgotten/never-independent evidence and excludes stable independent prerequisites", () => {
		const snapshot = reviewSnapshot(nodes, [], Date.parse(now));
		const item: ReviewItem = {
			id: "crosslink", name: "Crosslink", statement: "Network", state: "review", due: now,
			reps: 2, lapses: 1, stability: 3,
		};
		snapshot.scheduled = [item];
		const weak = weakPrerequisites(["shrinkage"], nodes, chains, snapshot, new Set());
		assert.deepEqual(weak[0]!.reasons.map((reason) => reason.code), ["prerequisite", "due", "weak", "weak"]);
		snapshot.scheduled = [{ ...item, due: "2026-12-01T00:00:00Z", lapses: 0 }];
		assert.deepEqual(weakPrerequisites(["shrinkage"], nodes, chains, snapshot, new Set(["crosslink"])), []);
		assert.deepEqual(weakPrerequisites(["crosslink"], nodes, chains, snapshot, new Set()), []);
	});
});
