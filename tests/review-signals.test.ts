import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GraphNode } from "../src/core/contracts/graph.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import {
	calibratedReviewGrade, checkReviewEventsOf, collectReviewEvents, reviewEventsOf, reviewSnapshot,
	type ReviewMissClass,
} from "../src/core/review.ts";

const DAY = 86400000;
const at = Date.parse("2026-11-01T12:00:00Z");
const node = (id: string, messageId = "teach"): GraphNode => ({
	id, name: id, statement: id, aliases: [], createdAt: new Date(at).toISOString(),
	provenance: [{ chatId: "lesson", messageId }],
});
function round(missClass: ReviewMissClass | null, outcome = "surrendered", confidence?: number): LhMessage[] {
	return [
		{ id: "pose", role: "assistant", timestamp: at + DAY - 1000, content: [{
			type: "toolCall", id: "p", name: "problem",
			arguments: { target: ["a", "b"], mode: "recall", statement: "Question", modelSolution: "Answer", confidence },
		}] },
		{ id: "posed", role: "toolResult", toolCallId: "p", toolName: "problem", isError: false, timestamp: at + DAY - 900 },
		{ id: "conclude", role: "assistant", timestamp: at + DAY, content: [{
			type: "toolCall", id: "c", name: "conclude", arguments: { outcome, rung: "R0", missClass },
		}] },
		{ id: "concluded", role: "toolResult", toolCallId: "c", toolName: "conclude", isError: false, timestamp: at + DAY + 1 },
	] as unknown as LhMessage[];
}
function check(correct: boolean, confidence: number, type = "check"): LhMessage[] {
	return [
		{ id: "teach", role: "assistant", timestamp: at, content: [{
			type: "toolCall", id: "q", name: "quiz", arguments: { type, nodeId: "plan-one", question: "Why?" },
		}] },
		{ id: "answer", role: "toolResult", toolName: "quiz", toolCallId: "q", isError: false,
			timestamp: at + 1000, details: { kind: "quiz", correct, confidence, dontKnow: false, answers: [] } },
	] as unknown as LhMessage[];
}

describe("review evidence and routing", () => {
	it("retains miss, rung, confidence, channel, time and explicit confusion targets", () => {
		const event = reviewEventsOf("practice", round("discrimination", "surrendered", 90))[0]!;
		assert.equal(event.missClass, "discrimination");
		assert.equal(event.rung, "R0");
		assert.equal(event.confidence, 90);
		assert.equal(event.channel, "typed");
		assert.equal(event.at, at + DAY);
		assert.deepEqual(event.confusionPair, ["a", "b"]);
		assert.equal(event.correct, false);
	});
	it("routes cue, discrimination, structural and execution/careless differently", () => {
		for (const [miss, routing] of [
			["cue", "recall"], ["discrimination", "discrimination"], ["structural", "teaching"],
			["execution", "execution"], ["careless", "execution"],
		] as const) {
			const snapshot = reviewSnapshot([node("a"), node("b")], [
				{ id: "practice", kind: "practice", messages: round(miss) },
			], at + 20 * DAY);
			assert.equal(snapshot.scheduled[0]!.routing, routing);
			assert.equal(snapshot.needsTeaching.length, miss === "structural" ? 2 : 0);
			if (miss === "structural") assert.equal(snapshot.sessionPicks.length, 0);
			if (miss === "discrimination") assert.deepEqual(snapshot.confusionPairs, [{ a: "a", b: "b", count: 1 }]);
			if (miss === "execution" || miss === "careless") {
				assert.equal(snapshot.events[0]!.grade, 2);
				assert.equal(snapshot.scheduled[0]!.lapses, 0);
			}
		}
	});
	it("removes a structural block after a later successful independent retrieval", () => {
		const later = round(null, "solved").map((message) => ({
			...message, id: `later-${message.id}`, timestamp: message.timestamp + DAY,
		}));
		const snapshot = reviewSnapshot([node("a")], [
			{ id: "first", kind: "practice", messages: round("structural") },
			{ id: "second", kind: "practice", messages: later },
		], at + 4 * DAY);
		assert.equal(snapshot.needsTeaching.length, 0);
	});
	it("keeps a confusable pair together in the next session even across a one-item budget", () => {
		const snapshot = reviewSnapshot([node("a"), node("b")], [
			{ id: "practice", kind: "practice", messages: round("discrimination") },
		], at + 20 * DAY, {
			requestRetention: 0.9, newPerDay: 20, perSession: 1, firstReviewDelayMs: DAY,
		});
		assert.deepEqual(snapshot.sessionPicks.map((item) => item.id), ["a", "b"]);
	});
	it("counts a first scheduled retrieval in completion and on-time statistics", () => {
		const snapshot = reviewSnapshot([node("a")], [
			{ id: "practice", kind: "practice", messages: round(null, "solved") },
		], at + 2 * DAY);
		assert.equal(snapshot.stats.scheduledReviews, 1);
		assert.equal(snapshot.stats.onTimeReviews, 1);
	});
});

describe("confidence calibration", () => {
	it("uses again for high-confidence errors and hard for low-confidence success", () => {
		assert.equal(calibratedReviewGrade(3, true, 30), 2);
		assert.equal(calibratedReviewGrade(1, false, 70), 1);
		assert.equal(calibratedReviewGrade(3, true, 31), 3);
	});
	it("halves the next interval and exposes the overconfident proposition", () => {
		const make = (confidence: number) => reviewSnapshot([node("a")], [
			{ id: "practice", kind: "practice", messages: round("cue", "surrendered", confidence) },
		], at + DAY);
		const ordinary = make(50);
		const dangerous = make(90);
		assert.equal(Date.parse(dangerous.scheduled[0]!.due) - at - DAY,
			(Date.parse(ordinary.scheduled[0]!.due) - at - DAY) * 0.5);
		assert.equal(dangerous.overconfident.length, 1);
	});
});

describe("teaching evidence", () => {
	it("maps check answers by their exact graph provenance and calibrates their grades", () => {
		for (const [correct, confidence, grade] of [[true, 90, 3], [false, 90, 1], [true, 20, 2]] as const) {
			const events = checkReviewEventsOf({ id: "lesson", messages: check(correct, confidence) }, [node("a")]);
			assert.equal(events.length, 1);
			assert.equal(events[0]!.grade, grade);
			assert.equal(events[0]!.source, "check");
		}
	});
	it("uses a unique proposition from explanation provenance under the same plan node", () => {
		const messages = check(true, 90);
		messages.unshift({ id: "explanation", role: "assistant", timestamp: at - 1000, content: [{
			type: "toolCall", id: "ex", name: "explain", arguments: { nodeId: "plan-one" },
		}] } as unknown as LhMessage);
		messages.splice(1, 0, { id: "ex-result", role: "toolResult", toolName: "explain", toolCallId: "ex",
			isError: false, timestamp: at - 900 } as unknown as LhMessage);
		assert.equal(collectReviewEvents([node("a", "explanation")], [{ id: "lesson", messages }]).length, 1);
	});
	it("excludes predictions, ambiguous mappings, dismissals and errored results", () => {
		assert.equal(checkReviewEventsOf({ id: "lesson", messages: check(true, 90, "predict") }, [node("a")]).length, 0);
		assert.equal(checkReviewEventsOf({ id: "lesson", messages: check(true, 90) }, [node("a"), node("b")]).length, 0);
		const messages = check(true, 90);
		(messages[1] as { isError: boolean }).isError = true;
		assert.equal(checkReviewEventsOf({ id: "lesson", messages }, [node("a")]).length, 0);
	});
	it("retains probe confidence only when the exact question has a unique proposition anchor", () => {
		const messages = check(false, 85);
		const call = messages[0] as unknown as { content: Array<{ name: string; arguments: object }> };
		call.content[0]!.name = "probe";
		call.content[0]!.arguments = { question: "What follows?" };
		const events = checkReviewEventsOf({ id: "lesson", messages }, [node("a")]);
		assert.equal(events[0]!.confidence, 85);
		assert.equal(events[0]!.source, "probe");
		assert.equal(events[0]!.grade, 1);
	});
});
