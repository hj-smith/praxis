import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatRecord, ChatSummary, GraphChain, GraphNode, NotesSource } from "../src/core/contracts.ts";
import { createGraphHistory, type GraphHistoryInput } from "../src/core/graph-history.ts";
import { graphSnapshot, getGraph, type GraphDeps } from "../src/core/graph.ts";
import { createTerrainHistory, memoryAtTime, type TerrainHistory } from "../src/core/graph-terrain.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { reviewSnapshotFromEvents, type ReviewEvent } from "../src/core/review.ts";
import { graphStore } from "../src/store/graph.ts";

const T0 = Date.parse("2026-11-01T09:00:00.000Z");
const DAY = 86_400_000;
const iso = (at: number): string => new Date(at).toISOString();
const privateText = "Private learner transcript body must not cross the graph API";
function node(id: string, sourceId = "lesson", at = T0 + 1000, messageId = "passage"): GraphNode {
	return { id, name: id, statement: privateText, aliases: [privateText], createdAt: iso(at),
		provenance: sourceId ? [{ chatId: sourceId, messageId }] : [] };
}
function chain(id: string, sourceId = "lesson", at = T0 + 1000): GraphChain {
	return { id, premises: ["a"], conclusion: "b", createdAt: iso(at),
		provenance: sourceId ? [{ chatId: sourceId, messageId: "" }] : [] };
}
function chat(id = "lesson", messages: LhMessage[] = [], kind?: "practice"): ChatRecord {
	return { id, title: `Title ${id}`, createdAt: iso(T0), updatedAt: iso(T0 + DAY), messages, kind };
}
function tool(name: string, id: string, args: Record<string, unknown>, at: number,
	details?: object, messageId = `${id}-message`): LhMessage[] {
	return [{ id: messageId, role: "assistant", timestamp: at, content: [
		{ type: "text", text: privateText }, { type: "toolCall", name, id, arguments: args },
	] }, { id: `${id}-result`, role: "toolResult", timestamp: at + 1,
		toolCallId: id, toolName: name, content: [{ type: "text", text: privateText }], isError: false, details,
	}] as unknown as LhMessage[];
}
function practice(id = "round", at = T0 + DAY, target = ["a", "b"]): LhMessage[] {
	return [
		...tool("problem", `${id}-problem`, { target, mode: "recall", statement: privateText }, at - 1000),
		...tool("conclude", `${id}-conclude`, { outcome: "solved", rung: "R0", confidence: 90 }, at),
	];
}
function check(id = "check", at = T0 + DAY, planId = "plan-one", messageId = "passage"): LhMessage[] {
	return tool("quiz", id, { type: "check", nodeId: planId, question: privateText }, at,
		{ kind: "quiz", correct: true, confidence: 20, dontKnow: false, answers: [privateText] }, messageId);
}
function input(overrides: Partial<GraphHistoryInput> = {}): GraphHistoryInput {
	const nodeLines = overrides.nodeLines ?? [];
	const chainLines = overrides.chainLines ?? [];
	return { nodeLines, chainLines, nodes: getGraph({ readNodes: () => [...nodeLines], readChains: () => [...chainLines] }).nodes,
		chats: [], sources: [], ...overrides };
}
function deps(nodeLines: GraphNode[], chainLines: GraphChain[], chats: ChatRecord[], sources: NotesSource[] = []): GraphDeps {
	return {
		chatStore: {
			getChat: (id: string) => chats.find((record) => record.id === id) ?? null,
			listChats: () => chats.map(({ id, title, createdAt, updatedAt, kind }) => ({
				id, title, createdAt, updatedAt, kind: kind ?? "teach", messageCount: 0,
				phase: "teach", pendingQuestion: false, pendingProblem: false,
			} as ChatSummary)),
		} as GraphDeps["chatStore"],
		graphStore: { readNodes: () => nodeLines, readChains: () => chainLines, readSources: () => sources,
			readPositions: (): ReturnType<GraphDeps["graphStore"]["readPositions"]> => ({ a: { x: 12, y: 34 } }),
		} as GraphDeps["graphStore"],
	};
}

describe("graph history recorded evidence", () => {
	it("verifies the current fs GraphStore returns raw append-order link and assertion rows", () => {
		const beforeNodes = graphStore.readNodes();
		const beforeChains = graphStore.readChains();
		const first = node("history-raw-a", "history-raw-one");
		const second = node("history-raw-a", "history-raw-two", T0 + DAY);
		const firstChain = chain("history-raw-chain", "history-raw-one");
		const secondChain = chain("history-raw-chain", "history-raw-two", T0 + DAY);
		try {
			graphStore.appendNode(first);
			graphStore.appendNode(second);
			graphStore.appendChain(firstChain);
			graphStore.appendChain(secondChain);
			assert.deepEqual(graphStore.readNodes().slice(-2), [first, second]);
			assert.deepEqual(graphStore.readChains().slice(-2), [firstChain, secondChain]);
			const merged = getGraph(graphStore);
			assert.equal(merged.nodes.find((record) => record.id === first.id)!.createdAt, first.createdAt);
			const history = createGraphHistory(input({ nodeLines: [first, second], chainLines: [firstChain, secondChain] }));
			assert.deepEqual(history.events.map((event) => event.at), [T0 + 1000, T0 + DAY]);
		} finally {
			graphStore.rewriteLedgers({ nodes: beforeNodes, chains: beforeChains });
		}
	});

	it("includes genuine empty sessions and imported sources at their own recorded times", () => {
		const chats = [chat("empty"), chat("practice", [], "practice")];
		const sources = [{ id: "src_notes", filePath: "G:\\notes\\Exact source.pdf", importedAt: iso(T0 - DAY) }];
		const history = createGraphHistory(input({ chats, sources }));
		assert.deepEqual(history.events.map(({ kind, at, title }) => ({ kind, at, title })), [
			{ kind: "source", at: T0 - DAY, title: "Exact source" },
			{ kind: "session", at: T0, title: "Title empty" },
			{ kind: "session", at: T0, title: "Title practice" },
		]);
		assert.ok(history.events.every((event) => event.nodeIds.length === 0 && event.chainIds.length === 0));
		assert.equal(history.events[0]!.chatId, undefined);
		assert.equal(history.events[0]!.sourceId, "src_notes");
	});

	it("groups only exact merge time and source, retaining later re-encounters", () => {
		const nodeLines = [node("a"), node("b"), node("a", "lesson", T0 + DAY),
			node("c", "other"), node("d", "lesson", T0 + 1001)];
		const chainLines = [chain("arg_one"), chain("arg_one", "other")];
		const history = createGraphHistory(input({ nodeLines, chainLines, chats: [chat(), chat("other")] }));
		const events = history.events.filter((event) => event.kind === "extraction");
		assert.equal(events.length, 4);
		const first = events.find((event) => event.sourceId === "lesson" && event.at === T0 + 1000)!;
		assert.deepEqual(first.nodeIds, ["a", "b"]);
		assert.deepEqual(first.chainIds, ["arg_one"]);
		assert.equal(first.title, "Title lesson");
		assert.equal(first.chatId, "lesson");
		assert.deepEqual(events.find((event) => event.at === T0 + DAY)!.nodeIds, ["a"]);
		assert.match(first.detail!, /proposition record/);
		assert.ok(history.limitations.some((limitation) => limitation.includes("not measured learning progress")));
	});

	it("does not select the first ambiguous source or merge unrelated unattributed rows", () => {
		const mixed = node("mixed");
		mixed.provenance.push({ chatId: "src_notes", messageId: "" });
		const history = createGraphHistory(input({ nodeLines: [mixed, node("unknown-a", ""), node("unknown-b", ""), node("orphan", "deleted")],
			chats: [chat()], sources: [{ id: "src_notes", filePath: "/notes.md", importedAt: iso(T0) }] }));
		const merges = history.events.filter((event) => event.kind === "extraction");
		assert.equal(merges.length, 4);
		const ambiguous = merges.find((event) => event.nodeIds.includes("mixed"))!;
		assert.equal(ambiguous.sourceId, undefined);
		assert.equal(ambiguous.chatId, undefined);
		assert.match(ambiguous.detail!, /lesson, src_notes/);
		const orphan = merges.find((event) => event.nodeIds.includes("orphan"))!;
		assert.equal(orphan.sourceId, "deleted");
		assert.equal(orphan.chatId, undefined);
		assert.equal(orphan.title, "deleted");
		assert.ok(history.limitations.some((limitation) => limitation.includes("ambiguous source provenance")));
	});

	it("does not discard missing provenance points to guess a single remaining source", () => {
		const partial = node("partial");
		partial.provenance.push({ chatId: " ", messageId: "" });
		const history = createGraphHistory(input({ nodeLines: [partial], chats: [chat()] }));
		const event = history.events.find((event) => event.kind === "extraction")!;
		assert.equal(event.sourceId, undefined);
		assert.equal(event.chatId, undefined);
		assert.match(event.detail!, /incomplete source provenance/);
	});

	it("keeps a source key matching both record types ambiguous", () => {
		const history = createGraphHistory(input({ nodeLines: [node("a")], chats: [chat()],
			sources: [{ id: "lesson", filePath: "/other.md", importedAt: iso(T0) }] }));
		const event = history.events.find((event) => event.kind === "extraction")!;
		assert.equal(event.title, "lesson");
		assert.equal(event.sourceId, "lesson");
		assert.equal(event.chatId, undefined);
		assert.match(event.detail!, /ambiguous/);
	});

	it("omits missing and invalid times without using session or source times as merge substitutes", () => {
		const messages = practice();
		delete (messages[2] as unknown as { timestamp?: number }).timestamp;
		const missingNode = { ...node("missing"), createdAt: "" };
		const invalidChain = { ...chain("bad-chain"), createdAt: "not a timestamp" };
		const history = createGraphHistory(input({ nodeLines: [missingNode], chainLines: [invalidChain],
			chats: [{ ...chat(), createdAt: "" }, chat("practice", messages, "practice")],
			sources: [{ id: "src_invalid", filePath: "/bad.md", importedAt: "invalid" }] }));
		assert.deepEqual(history.events.map((event) => event.kind), ["session"]);
		assert.equal(history.events[0]!.at, T0);
		assert.ok(history.limitations.some((limitation) => limitation.includes("omitted")));
	});

	it("retains an explicitly recorded epoch zero while rejecting missing review timestamps", () => {
		const history = createGraphHistory(input({ nodeLines: [node("a")],
			chats: [chat("practice", practice("epoch", 0, ["a"]), "practice")] }));
		assert.equal(history.events.find((event) => event.kind === "review")!.at, 0);
	});

	it("omits undated grades from timeline and terrain instead of publishing parser fallback zero", () => {
		const undatedPractice = practice("undated", T0 + DAY, ["a"]);
		delete (undatedPractice[2] as unknown as { timestamp?: number }).timestamp;
		const undatedCheck = check("undated-check");
		delete (undatedCheck[1] as unknown as { timestamp?: number }).timestamp;
		const invalidPractice = practice("invalid", T0 + DAY, ["a"]);
		(invalidPractice[2] as { timestamp: number }).timestamp = Number.NaN;
		const chats = [chat("practice", [...undatedPractice, ...invalidPractice], "practice"), chat("lesson", undatedCheck)];
		const nodes = [node("a")];
		const history = createGraphHistory(input({ nodeLines: nodes, chats }));
		assert.equal(history.events.filter((event) => event.kind === "review").length, 0);
		assert.deepEqual(createTerrainHistory(chats, nodes).events, []);
	});

	it("groups one practice conclusion's surviving targets while keeping separate calls distinct", () => {
		const history = createGraphHistory(input({ nodeLines: [node("a"), node("b")],
			chats: [chat("practice", [...practice("one"), ...practice("two", T0 + DAY, ["a", "deleted"])], "practice")] }));
		const reviews = history.events.filter((event) => event.kind === "review");
		assert.equal(reviews.length, 2);
		assert.deepEqual(reviews[0]!.nodeIds, ["a", "b"]);
		assert.deepEqual(reviews[1]!.nodeIds, ["a"]);
		assert.equal(reviews[0]!.at, T0 + DAY, "uses conclude assistant timestamp, not tool-result time");
		assert.match(reviews[0]!.detail!, /FSRS grade\(s\): 3 \/ 4/);
	});

	it("includes uniquely mapped teaching checks, excluding ambiguous, prediction, refused and dismissed evidence", () => {
		const good = check();
		const ambiguous = check("ambiguous", T0 + DAY, "plan-two", "ambiguous-passage");
		const prediction = check("prediction", T0 + DAY, "plan-three", "prediction-passage");
		(prediction[0] as unknown as { content: Array<{ type: string; arguments?: { type: string } }> }).content[1]!.arguments!.type = "predict";
		const refused = check("refused");
		(refused[1] as { isError: boolean }).isError = true;
		const dismissed = check("dismissed");
		(dismissed[1] as unknown as { details: { dismissed: boolean } }).details.dismissed = true;
		const history = createGraphHistory(input({ nodeLines: [node("a"), node("b", "lesson", T0, "ambiguous-passage"),
			node("c", "lesson", T0, "ambiguous-passage"), node("d", "lesson", T0, "prediction-passage")],
			chats: [chat("lesson", [...good, ...ambiguous, ...prediction, ...refused, ...dismissed])] }));
		const reviews = history.events.filter((event) => event.kind === "review");
		assert.equal(reviews.length, 1);
		assert.deepEqual(reviews[0]!.nodeIds, ["a"]);
		assert.equal(reviews[0]!.at, T0 + DAY + 1, "teaching grades use the answered result timestamp");
		assert.match(reviews[0]!.detail!, /Teaching check; recorded FSRS grade\(s\): 2 \/ 4/);
	});

	it("never serializes transcript prose, answers, node statements or aliases in timeline", () => {
		const history = createGraphHistory(input({ nodeLines: [node("a")],
			chats: [chat("lesson", check()), chat("practice", practice("private", T0 + DAY, ["a"]), "practice")] }));
		const serialized = JSON.stringify(history);
		assert.equal(serialized.includes(privateText), false);
		assert.equal(serialized.includes('"messages"'), false);
		assert.equal(serialized.includes('"arguments"'), false);
		assert.deepEqual(history, createGraphHistory(input({ nodeLines: [node("a")],
			chats: [chat("lesson", check()), chat("practice", practice("private", T0 + DAY, ["a"]), "practice")] })));
		assert.ok(history.limitations.some((limitation) => limitation.includes("deletions") && limitation.includes("simplification")));
		assert.ok(history.limitations.some((limitation) => limitation.includes("current layout")));
	});
});

describe("graph snapshot history integration", () => {
	it("keeps legacy graph APIs and includes all sessions/imports plus exact raw merge history", () => {
		const nodeLines = [node("a"), node("b", "lesson", T0 + 1000, "other-passage"), node("a", "later", T0 + DAY)];
		const chats = [chat("lesson", check()), chat("later"), chat("not-extracted"), chat("practice", practice(), "practice")];
		const snapshot = graphSnapshot(deps(nodeLines, [chain("arg_one")], chats,
			[{ id: "src_empty", filePath: "/Unextracted.pdf", importedAt: iso(T0 - DAY) }]));
		assert.equal(snapshot.propositions.length, 2);
		assert.equal(snapshot.propositions[0]!.createdAt, iso(T0 + 1000));
		assert.deepEqual(snapshot.positions, { a: { x: 12, y: 34 } });
		assert.equal(snapshot.sessions.lesson, "Title lesson");
		assert.equal(snapshot.sessions["not-extracted"], undefined, "legacy sessions map stays graph-source-scoped");
		assert.equal(snapshot.timeline!.events.filter((event) => event.kind === "session").length, 4);
		assert.equal(snapshot.timeline!.events.find((event) => event.kind === "source")!.sourceId, "src_empty");
		assert.ok(snapshot.timeline!.events.some((event) => event.kind === "extraction" && event.at === T0 + DAY && event.sourceId === "later"));
		assert.equal(snapshot.terrain.events.filter((event) => event.source === "check").length, 1);
		assert.equal(JSON.stringify(snapshot.terrain).includes(privateText), false);
		assert.equal(JSON.stringify(snapshot.timeline).includes(privateText), false);
	});

	it("lists unrelated sessions without rereading their transcripts while retaining relevant checks and practice", () => {
		const chats = [chat("lesson", check()), chat("unrelated"), chat("practice", practice(), "practice")];
		const input = deps([node("a"), node("b", "lesson", T0 + 1000, "other-passage")], [chain("arg_one")], chats);
		const readChat = input.chatStore.getChat;
		const reads: string[] = [];
		input.chatStore.getChat = (id) => { reads.push(id); return readChat(id); };
		const snapshot = graphSnapshot(input);
		assert.ok(snapshot.timeline!.events.some((event) => event.kind === "session" && event.chatId === "unrelated"));
		assert.ok(snapshot.timeline!.events.some((event) => event.kind === "review" && event.chatId === "lesson"));
		assert.ok(snapshot.timeline!.events.some((event) => event.kind === "review" && event.chatId === "practice"));
		assert.equal(reads.includes("unrelated"), false);
	});
});

describe("terrain uses graded evidence directly", () => {
	it("retains teaching check grades and confidence without invented practice messages", () => {
		const nodes = [node("a", "lesson", T0)];
		const lesson = chat("lesson", check());
		const history = createTerrainHistory([lesson], nodes);
		assert.equal(history.events[0]!.source, "check");
		assert.equal(history.events[0]!.confidence, 20);
		assert.equal(history.events[0]!.grade, 2);
		const at = T0 + 2 * DAY;
		const expected = reviewSnapshotFromEvents(nodes, [lesson], history.events, at, undefined, new Map([["lesson", T0]]));
		assert.deepEqual([...memoryAtTime(nodes, history, at).values()], expected.scheduled);
	});

	it("preserves actual grade 4, high-confidence errors, miss routing and channels", () => {
		const nodes = [node("a", "lesson", T0), node("b", "lesson", T0)];
		const evidence: ReviewEvent[] = [
			{ nodeId: "a", at: T0 + DAY, grade: 4, chatId: "practice", concludeCallId: "easy", confidence: 90,
				correct: true, rung: "R0", channel: "heard", source: "practice" },
			{ nodeId: "b", at: T0 + DAY, grade: 1, chatId: "practice", concludeCallId: "miss", confidence: 95,
				correct: false, missClass: "structural", channel: "spoken", source: "practice" },
		];
		const history: TerrainHistory = { events: evidence, sessions: {
			lesson: { createdAt: iso(T0) }, practice: { createdAt: iso(T0), kind: "practice" },
		} };
		const at = T0 + 2 * DAY;
		const expected = reviewSnapshotFromEvents(nodes, [{ id: "lesson" }, { id: "practice", kind: "practice" }], evidence,
			at, undefined, new Map([["lesson", T0]]));
		const actual = memoryAtTime(nodes, history, at);
		assert.deepEqual([...actual.values()], expected.scheduled);
		assert.equal(actual.get("a")!.lastConfidence, 90);
		assert.equal(actual.get("a")!.lastChannel, "heard");
		assert.equal(actual.get("b")!.lastMissClass, "structural");
		assert.equal(actual.get("b")!.routing, "teaching");
		assert.equal(actual.get("b")!.lastConfidence, 95);
	});

	it("excludes future sessions and events even when a future session carries an earlier event time", () => {
		const nodes = [node("a", "lesson", T0)];
		const history: TerrainHistory = { sessions: { lesson: { createdAt: iso(T0) }, future: { createdAt: iso(T0 + 3 * DAY) } },
			events: [{ nodeId: "a", at: T0 + DAY, grade: 3, chatId: "future", concludeCallId: "future" }] };
		assert.equal(memoryAtTime(nodes, history, T0 + 2 * DAY).get("a")!.reps, 0);
	});
});
