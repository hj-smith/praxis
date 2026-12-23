/**
 * SPACED REVIEW (fork feature): grading map, transcript fold, and the FSRS
 * snapshot's queue rules (taught-only entry, first review a day later,
 * daily new cap, review-first picks).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { GraphNode } from "../src/core/contracts/graph.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { createT } from "../lib/i18n/translate.ts";
import { gradeForConclude, reviewEventsOf, reviewOpeningPrompt, reviewSnapshot, REVIEW_DEFAULTS } from "../src/core/review.ts";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-11-01T09:00:00Z");

function node(id: string, createdMs: number, chatId = "chat_teach"): GraphNode {
	return {
		id,
		name: id,
		statement: `statement of ${id}`,
		aliases: [],
		createdAt: new Date(createdMs).toISOString(),
		provenance: [{ chatId, messageId: "m1" }],
	};
}

let seq = 0;
function practiceRound(target: string[] | undefined, outcome: string, rung: string | null, atMs: number, refused = false): LhMessage[] {
	const p = `call_p${++seq}`;
	const c = `call_c${seq}`;
	const stamps = { api: "faux", provider: "test", model: "m", usage: {}, stopReason: "toolUse" };
	return [
		{
			id: `a_${p}`,
			role: "assistant",
			content: [{ type: "toolCall", id: p, name: "problem", arguments: { statement: "s", mode: "recall", modelSolution: "x", ...(target ? { target } : {}) } }],
			timestamp: atMs - 1000,
			...stamps,
		},
		{ id: `r_${p}`, role: "toolResult", toolCallId: p, toolName: "problem", content: [], isError: false, timestamp: atMs - 900 },
		{
			id: `a_${c}`,
			role: "assistant",
			content: [{ type: "toolCall", id: c, name: "conclude", arguments: { outcome, verdict: "v", rung, missClass: null, retest: false } }],
			timestamp: atMs,
			...stamps,
		},
		{ id: `r_${c}`, role: "toolResult", toolCallId: c, toolName: "conclude", content: [], isError: refused, timestamp: atMs + 1 },
	] as unknown as LhMessage[];
}

describe("gradeForConclude", () => {
	it("maps outcome + hint rung to FSRS ratings", () => {
		assert.equal(gradeForConclude("solved", null), 3);
		assert.equal(gradeForConclude("solved", "R0"), 3);
		assert.equal(gradeForConclude("solved", "R2"), 2);
		assert.equal(gradeForConclude("solvedWithHints", "R1"), 2);
		assert.equal(gradeForConclude("solvedWithHints", "R4"), 1);
		assert.equal(gradeForConclude("movedOn", null), 1);
		assert.equal(gradeForConclude("surrendered", "R5"), 1);
		assert.equal(gradeForConclude("dismissed", null), null);
	});
});

describe("reviewEventsOf", () => {
	it("excludes worked examples while grading completion problems normally", () => {
		const worked = practiceRound(["n_a"], "solved", null, T0);
		const completion = practiceRound(["n_a"], "solvedWithHints", "R1", T0 + 10_000);
		for (const [messages, mode] of [[worked, "worked"], [completion, "completion"]] as const) {
			const pose = messages[0] as unknown as { content: Array<{ arguments: { mode: string } }> };
			pose.content[0]!.arguments.mode = mode;
		}
		const events = reviewEventsOf("chat_p", [...worked, ...completion]);
		assert.deepEqual(events.map((e) => [e.nodeId, e.grade, e.at]), [["n_a", 2, T0 + 10_000]]);
	});

	it("emits one event per target of each clean, graded conclude", () => {
		const messages = [
			...practiceRound(["n_a", "n_b"], "solved", null, T0),
			...practiceRound(undefined, "solved", null, T0 + 10_000), // untagged → nothing
			...practiceRound(["n_a"], "dismissed", null, T0 + 20_000), // skipped → nothing
			...practiceRound(["n_b"], "movedOn", null, T0 + 30_000, true), // errored conclude → nothing
		];
		const events = reviewEventsOf("chat_p", messages);
		assert.deepEqual(events.map((e) => [e.nodeId, e.grade]), [["n_a", 3], ["n_b", 3]]);
		assert.equal(events[0]!.at, T0);
	});
});

describe("reviewEventsOf — same-reply conclude then pose", () => {
	it("grades the problem that was concluded, not the one posed after it", () => {
		const first = practiceRound(["n_first"], "solved", null, T0);
		// Merge the conclude of round 1 with the pose of round 2 into one reply.
		const second = practiceRound(["n_second"], "movedOn", null, T0 + 60_000);
		const concludeMsg = first[2] as unknown as { content: unknown[] };
		const poseMsg = second[0] as unknown as { content: unknown[] };
		const merged = { ...(first[2] as object), content: [...concludeMsg.content, ...poseMsg.content] } as unknown as LhMessage;
		const messages = [first[0]!, first[1]!, merged, first[3]!, second[1]!, second[2]!, second[3]!];
		const events = reviewEventsOf("chat_p", messages);
		assert.deepEqual(events.map((e) => [e.nodeId, e.grade]), [["n_first", 3], ["n_second", 1]]);
	});
});

describe("reviewSnapshot", () => {
	it("an imported proposition taught later is due a day after the teaching session, not the import", () => {
		const n = { ...node("n_mixed", T0, "src_notes") };
		n.provenance = [...n.provenance, { chatId: "chat_teach_late", messageId: "m9" }];
		const teachStarts = new Map([["chat_teach_late", T0 + 7 * DAY]]);
		const snap = reviewSnapshot([n], [], T0 + 7 * DAY + DAY / 2, REVIEW_DEFAULTS, teachStarts);
		assert.equal(snap.dueNew.length, 0);
		assert.equal(Date.parse(snap.scheduled[0]!.due), T0 + 8 * DAY);
	});

	it("queues taught propositions a day after birth; imported-only ones stay out", () => {
		const nodes = [node("n_taught", T0), node("n_imported", T0, "src_notes")];
		const early = reviewSnapshot(nodes, [], T0 + DAY / 2);
		assert.equal(early.stats.scheduled, 1);
		assert.equal(early.dueNew.length, 0);
		const later = reviewSnapshot(nodes, [], T0 + DAY + 1);
		assert.deepEqual(later.dueNew.map((i) => i.id), ["n_taught"]);
		assert.deepEqual(later.sessionPicks.map((i) => i.id), ["n_taught"]);
	});

	it("a good review pushes the next due date out; a lapse brings it back sooner", () => {
		const nodes = [node("n_good", T0), node("n_bad", T0)];
		const chat = {
			id: "chat_p",
			kind: "practice",
			messages: [...practiceRound(["n_good"], "solved", null, T0 + DAY + 1000), ...practiceRound(["n_bad"], "surrendered", null, T0 + DAY + 2000)],
		};
		const snap = reviewSnapshot(nodes, [chat], T0 + DAY + 5000);
		const good = snap.scheduled.find((i) => i.id === "n_good")!;
		const bad = snap.scheduled.find((i) => i.id === "n_bad")!;
		assert.equal(good.reps, 1);
		assert.ok(Date.parse(good.due) > Date.parse(bad.due), "good is scheduled later than again");
		assert.ok(Date.parse(good.due) - (T0 + DAY) >= DAY, "good waits at least a day");
		assert.equal(snap.stats.totalReviews, 2);
	});

	it("caps new propositions per day and lists due reviews first", () => {
		const now = T0 + 10 * DAY;
		const nodes = Array.from({ length: 30 }, (_, i) => node(`n_${String(i).padStart(2, "0")}`, T0 + i * 1000));
		// n_00 was reviewed long ago and is overdue now.
		const chat = { id: "chat_p", kind: "practice", messages: practiceRound(["n_00"], "solved", null, T0 + DAY) };
		const snap = reviewSnapshot(nodes, [chat], now);
		assert.deepEqual(snap.dueReviews.map((i) => i.id), ["n_00"]);
		assert.equal(snap.dueNew.length, REVIEW_DEFAULTS.newPerDay);
		assert.equal(snap.newBacklog, 29 - REVIEW_DEFAULTS.newPerDay);
		assert.equal(snap.sessionPicks.length, REVIEW_DEFAULTS.perSession);
		assert.equal(snap.sessionPicks[0]!.id, "n_00");
		assert.ok(snap.sessionPicks[0]!.retrievability! < 1);
	});

	it("ignores teaching chats and reviews of deleted propositions", () => {
		const nodes = [node("n_a", T0)];
		const chats = [
			{ id: "chat_t", kind: "teach", messages: practiceRound(["n_a"], "solved", null, T0 + DAY) },
			{ id: "chat_p", kind: "practice", messages: practiceRound(["n_gone"], "solved", null, T0 + DAY) },
		];
		const snap = reviewSnapshot(nodes, chats, T0 + 2 * DAY);
		assert.equal(snap.stats.totalReviews, 0);
		assert.equal(snap.scheduled[0]!.reps, 0);
	});
});

describe("reviewOpeningPrompt & main.reviewOpening", () => {
	it("constrains spaced review dialogue prompts to 1–2 min short conceptual/boundary checks without unrequested derivations", () => {
		const enPrompt = reviewOpeningPrompt(4);
		assert.match(enPrompt, /^Spaced review: 4 propositions are due\./);
		assert.match(enPrompt, /1–2 minutes/);
		assert.match(enPrompt, /conceptual discrimination|condition perturbation|boundary judgment|error-spotting/);
		assert.match(enPrompt, /never ask for full hand-derived long formulas/i);

		const zhPrompt = createT("zh-CN")("main.reviewOpening", { n: 4 });
		assert.match(zhPrompt, /^间隔复习：有 4 个命题到期。/);
		assert.match(zhPrompt, /1–2 分钟/);
		assert.match(zhPrompt, /概念辨析.*条件扰动.*边界判断.*隐蔽找错/);
		assert.match(zhPrompt, /严禁要求手推长公式/);
	});
});
