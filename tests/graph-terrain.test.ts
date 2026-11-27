import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { JsonObject } from "@earendil-works/pi-ai";
import type { GraphChain, GraphNode } from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import {
	computeElevations,
	createTerrainHistory,
	filterGraphAtTime,
	marchingSquares,
	memoryAtTime,
	memoryBand,
	sampleTerrainField,
	type TerrainField,
	type TerrainHistoryChat,
} from "../src/core/graph-terrain.ts";
import { REVIEW_DEFAULTS, reviewEventsOf, reviewSnapshot, type ReviewItem } from "../src/core/review.ts";

const T0 = Date.parse("2026-11-01T09:00:00Z");
const DAY = 86_400_000;
const iso = (at: number): string => new Date(at).toISOString();
const bounds = { minX: 0, minY: 0, maxX: 2, maxY: 2 };

function node(id: string, createdAt = T0, chatId = "teach"): GraphNode {
	return { id, name: id, statement: `Statement ${id}`, aliases: [], createdAt: iso(createdAt),
		provenance: [{ chatId, messageId: "m1" }] };
}

function chain(id: string, premises: string[], conclusion: string, createdAt = T0): GraphChain {
	return { id, premises, conclusion, createdAt: iso(createdAt), provenance: [{ chatId: "teach", messageId: "" }] };
}

function round(id: string, target: string[], outcome: string, rung: string | null, at: number): LhMessage[] {
	const calls: Array<{ id: string; name: string; arguments: JsonObject }> = [
		{ id: `${id}_p`, name: "problem", arguments: { target, statement: "Private learner content", mode: "recall" } },
		{ id: `${id}_c`, name: "conclude", arguments: { outcome, rung } },
	];
	return calls.flatMap((call): LhMessage[] => [{
		id: `${call.id}_m`, role: "assistant", api: "openai-responses", provider: "test", model: "test",
		stopReason: "toolUse", timestamp: at,
		usage: {
			input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		content: [{ type: "toolCall", ...call }],
	}, {
		id: `${call.id}_r`, role: "toolResult", toolName: call.name, toolCallId: call.id,
		content: [], isError: false, timestamp: at,
	}]);
}

function practice(messages: LhMessage[], id = "practice"): TerrainHistoryChat {
	return { id, kind: "practice", createdAt: iso(T0), messages };
}

const teaching: TerrainHistoryChat = {
	id: "teach", createdAt: iso(T0), language: { target: "es", native: "zh-CN" }, messages: [],
};

describe("terrain elevations", () => {
	it("assigns foundations zero, normalizes a chain, and retains disconnected foundations", () => {
		const result = computeElevations([node("a"), node("b"), node("c"), node("alone")], [
			chain("ab", ["a"], "b"), chain("bc", ["b"], "c"),
		]);
		assert.deepEqual([...result], [
			["a", { level: 0, elevation: 0 }], ["b", { level: 1, elevation: 0.5 }],
			["c", { level: 2, elevation: 1 }], ["alone", { level: 0, elevation: 0 }],
		]);
	});

	it("takes the longest premise path at a joint conclusion and across independent arguments", () => {
		const result = computeElevations([node("a"), node("b"), node("c"), node("d"), node("e")], [
			chain("ab", ["a"], "b"), chain("bc", ["b"], "c"), chain("join", ["a", "c"], "d"),
			chain("short", ["a"], "e"), chain("long", ["d"], "e"),
		]);
		assert.deepEqual(result.get("d"), { level: 3, elevation: 0.75 });
		assert.deepEqual(result.get("e"), { level: 4, elevation: 1 });
	});

	it("contracts a cycle before counting layers, including entering and leaving edges", () => {
		const result = computeElevations([node("a"), node("b"), node("c"), node("d")], [
			chain("ab", ["a"], "b"), chain("bc", ["b"], "c"), chain("cb", ["c"], "b"), chain("cd", ["c"], "d"),
		]);
		assert.deepEqual([...result.values()], [
			{ level: 0, elevation: 0 }, { level: 1, elevation: 0.5 },
			{ level: 1, elevation: 0.5 }, { level: 2, elevation: 1 },
		]);
	});

	it("keeps a closed cycle and a self loop at ground level", () => {
		const result = computeElevations([node("a"), node("b"), node("c")], [
			chain("ab", ["a"], "b"), chain("ba", ["b"], "a"), chain("cc", ["c"], "c"),
		]);
		assert.ok([...result.values()].every(({ level, elevation }) => level === 0 && elevation === 0));
	});

	it("supports empty graphs and chains with no premises", () => {
		assert.deepEqual(computeElevations([], []), new Map());
		assert.deepEqual(computeElevations([node("a")], [chain("a", [], "a")]).get("a"), { level: 0, elevation: 0 });
	});
});

describe("terrain scalar field and contours", () => {
	it("interpolates exact node heights and the symmetric midpoint on a row-major grid", () => {
		const field = sampleTerrainField([
			{ x: 0, y: 0, elevation: 0 }, { x: 2, y: 0, elevation: 1 },
		], bounds, 3, 2);
		assert.deepEqual(field, { columns: 3, rows: 2, bounds, values: [0, 0.5, 1, 1 / 3, 0.5, 2 / 3] });
	});

	it("handles an empty map and preserves a constant elevation field", () => {
		assert.deepEqual(sampleTerrainField([], bounds, 2, 2).values, [0, 0, 0, 0]);
		assert.ok(sampleTerrainField([{ x: 1, y: 1, elevation: 0.4 }], bounds, 3, 3)
			.values.every((height) => Math.abs(height - 0.4) < 1e-12));
	});

	it("finds the known vertical isoline with linear edge interpolation", () => {
		const field: TerrainField = { columns: 2, rows: 2, bounds, values: [0, 1, 0, 1] };
		assert.deepEqual(marchingSquares(field, [0.25, 0.75]), [
			{ level: 0.25, from: { x: 0.5, y: 0 }, to: { x: 0.5, y: 2 } },
			{ level: 0.75, from: { x: 1.5, y: 0 }, to: { x: 1.5, y: 2 } },
		]);
	});

	it("finds a horizontal isoline and omits levels outside the field", () => {
		const field: TerrainField = { columns: 2, rows: 2, bounds, values: [0, 0, 1, 1] };
		assert.deepEqual(marchingSquares(field, [-1, 0.5, 2]), [
			{ level: 0.5, from: { x: 2, y: 1 }, to: { x: 0, y: 1 } },
		]);
	});

	it("joins neighboring cells at the same exact isoline coordinate", () => {
		const field: TerrainField = { columns: 3, rows: 2, bounds, values: [0, 0, 0, 1, 1, 1] };
		assert.deepEqual(marchingSquares(field, [0.5]), [
			{ level: 0.5, from: { x: 1, y: 1 }, to: { x: 0, y: 1 } },
			{ level: 0.5, from: { x: 2, y: 1 }, to: { x: 1, y: 1 } },
		]);
	});

	it("resolves a saddle into two deterministic segments instead of crossing lines", () => {
		const field: TerrainField = { columns: 2, rows: 2, bounds, values: [1, 0, 0, 1] };
		assert.deepEqual(marchingSquares(field, [0.5]), [
			{ level: 0.5, from: { x: 1, y: 0 }, to: { x: 2, y: 1 } },
			{ level: 0.5, from: { x: 1, y: 2 }, to: { x: 0, y: 1 } },
		]);
	});

	it("draws no contours on a uniform field, even at its exact level", () => {
		const field: TerrainField = { columns: 2, rows: 2, bounds, values: [0.5, 0.5, 0.5, 0.5] };
		assert.deepEqual(marchingSquares(field, [0, 0.5, 1]), []);
	});
});

describe("terrain time filtering", () => {
	it("includes the createdAt boundary and requires the chain and every endpoint to exist", () => {
		const nodes = [node("a"), node("b", T0 + DAY), node("c", T0 + 2 * DAY)];
		const chains = [chain("ab", ["a"], "b", T0 + DAY), chain("abc", ["a", "c"], "b"),
			chain("future", ["a"], "b", T0 + 2 * DAY), chain("missing", ["a"], "absent")];
		const result = filterGraphAtTime(nodes, chains, T0 + DAY);
		assert.deepEqual(result.nodes.map(({ id }) => id), ["a", "b"]);
		assert.deepEqual(result.chains.map(({ id }) => id), ["ab"]);
		assert.equal(filterGraphAtTime(nodes, chains, T0 - 1).nodes.length, 0);
	});
});

describe("terrain memory history", () => {
	it("keeps only extracted practice events and compact session language metadata", () => {
		const practiceChat = practice(round("one", ["a"], "solved", "R0", T0 + DAY));
		const history = createTerrainHistory([teaching, practiceChat]);
		assert.deepEqual(history.events, reviewEventsOf(practiceChat.id, practiceChat.messages));
		assert.deepEqual(history.sessions.teach, { createdAt: iso(T0), language: { target: "es", native: "zh-CN" } });
		assert.deepEqual(history.sessions.practice, { createdAt: iso(T0), kind: "practice" });
		assert.ok(!JSON.stringify(history).includes("Private learner content"));
		assert.ok(!JSON.stringify(history).includes("messages"));
	});

	it("ignores teaching practice-shaped calls, refused conclusions, and worked examples", () => {
		const refused = round("refused", ["a"], "solved", "R0", T0 + DAY);
		const refusal = refused[3]!;
		if (refusal.role === "toolResult") refusal.isError = true;
		const worked = round("worked", ["a"], "solved", "R0", T0 + DAY);
		const pose = worked[0]!;
		if (pose.role === "assistant" && pose.content[0]!.type === "toolCall") pose.content[0]!.arguments.mode = "worked";
		assert.deepEqual(createTerrainHistory([
			{ ...teaching, messages: round("teach", ["a"], "solved", null, T0) }, practice([...refused, ...worked]),
		]).events, []);
	});

	it("replays at the historical instant, includes its boundary, and excludes future reviews and nodes", () => {
		const nodes = [node("a"), node("future", T0 + 3 * DAY)];
		const past = round("past", ["a"], "solvedWithHints", "R1", T0 + DAY);
		const future = round("future", ["a"], "surrendered", null, T0 + 2 * DAY);
		const history = createTerrainHistory([teaching, practice([...past, ...future])]);
		const before = memoryAtTime(nodes, history, T0 + DAY - 1);
		assert.equal(before.get("a")!.reps, 0);
		assert.equal(before.has("future"), false);
		const atReview = memoryAtTime(nodes, history, T0 + DAY);
		const expected = reviewSnapshot([nodes[0]!], [teaching, practice(past)], T0 + DAY, REVIEW_DEFAULTS,
			new Map([[teaching.id, T0]])).scheduled[0]!;
		assert.deepEqual(atReview.get("a"), expected);
		assert.equal(atReview.get("a")!.reps, 1);
		assert.equal(memoryAtTime(nodes, history, T0 + 2 * DAY).get("a")!.reps, 2);
	});

	it("preserves chronological FSRS grades across multiple practice sessions", () => {
		const nodes = [node("a"), node("b")];
		const chats = [teaching,
			practice(round("later", ["a", "b"], "solved", "R0", T0 + 3 * DAY), "late"),
			practice(round("early", ["a"], "surrendered", null, T0 + DAY), "early"),
			practice(round("middle", ["a"], "solvedWithHints", "R1", T0 + 2 * DAY), "middle"),
		];
		const at = T0 + 4 * DAY;
		assert.deepEqual([...memoryAtTime(nodes, createTerrainHistory(chats), at).values()],
			reviewSnapshot(nodes, chats, at, REVIEW_DEFAULTS, new Map([["teach", T0]])).scheduled);
	});

	it("does not let a future teaching introduction schedule an imported node in the past", () => {
		const imported = node("a", T0, "src_notes");
		imported.provenance.push({ chatId: "late_teach", messageId: "m2" });
		const history = createTerrainHistory([{ id: "late_teach", createdAt: iso(T0 + 7 * DAY),
			language: { target: "ja", native: "en" }, messages: [] }]);
		assert.equal(memoryAtTime([imported], history, T0 + DAY).has("a"), false);
		const later = memoryAtTime([imported], history, T0 + 7 * DAY).get("a")!;
		assert.equal(later.due, iso(T0 + 8 * DAY));
		assert.equal(later.language!.target, "ja");
	});

	it("does not leak future session language metadata into past memory items", () => {
		const n = node("a");
		n.provenance.push({ chatId: "late", messageId: "m2" });
		const history = createTerrainHistory([
			{ ...teaching, language: undefined },
			{ ...teaching, id: "late", createdAt: iso(T0 + DAY) },
		]);
		assert.equal(memoryAtTime([n], history, T0 + DAY - 1).get("a")!.language, undefined);
		assert.equal(memoryAtTime([n], history, T0 + DAY).get("a")!.language!.target, "es");
	});

	it("preserves spoken and heard channel metadata from the graded history", () => {
		const history = createTerrainHistory([teaching, practice(round("a", ["a"], "solved", "R0", T0 + DAY))]);
		history.events[0]!.channel = "spoken";
		assert.equal(memoryAtTime([node("a")], history, T0 + DAY).get("a")!.lastChannel, "spoken");
		history.events[0]!.channel = "heard";
		assert.equal(memoryAtTime([node("a")], history, T0 + DAY).get("a")!.lastChannel, "heard");
	});
});

describe("terrain memory bands", () => {
	const item: ReviewItem = {
		id: "a", name: "a", statement: "a", state: "review", due: iso(T0 + DAY),
		reps: 2, lapses: 0, stability: 4, retrievability: 0.95,
	};

	it("marks never-practiced nodes before testing due time", () => {
		assert.equal(memoryBand(undefined, T0), "unpracticed");
		assert.equal(memoryBand({ ...item, reps: 0, due: iso(T0 - DAY) }, T0), "unpracticed");
	});

	it("marks any recorded lapse as forgotten, before due/stable", () => {
		assert.equal(memoryBand({ ...item, lapses: 1 }, T0), "forgotten");
		assert.equal(memoryBand({ ...item, lapses: 1 }, T0 + DAY), "forgotten");
	});

	it("includes the due-time and 0.9 retention boundaries", () => {
		assert.equal(memoryBand(item, T0 + DAY), "due");
		assert.equal(memoryBand({ ...item, retrievability: 0.9 }, T0), "stable");
		assert.equal(memoryBand({ ...item, retrievability: 0.899 }, T0), "fading");
	});
});
