import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createEmptyCard, fsrs, generatorParameters, type Grade } from "ts-fsrs";
import { REVIEW_DEFAULTS, reviewSnapshotFromEvents, type ReviewEvent } from "../src/core/review.ts";
import type { GraphNode } from "../src/core/contracts.ts";

const T0 = Date.parse("2026-11-01T10:00:00Z");
const DAY = 86_400_000;
const node: GraphNode = {
	id: "a", name: "A", statement: "Statement A", aliases: [], createdAt: new Date(T0).toISOString(),
	provenance: [{ chatId: "lesson", messageId: "explanation" }],
};
const chats = [{ id: "lesson", createdAt: new Date(T0).toISOString(), language: { target: "es", native: "zh-CN" } }];
const event = (grade: ReviewEvent["grade"], at: number, extra: Partial<ReviewEvent> = {}): ReviewEvent => ({
	nodeId: "a", chatId: "practice", concludeCallId: `c-${at}`, at, grade, source: "practice", ...extra,
});

describe("historical review evidence", () => {
	it("retains easy grades instead of translating them into good", () => {
		const events = [event(4, T0 + DAY)];
		const snapshot = reviewSnapshotFromEvents([node], chats, events, T0 + 2 * DAY);
		// This isolated node has no downstream dependencies, so it uses the standard tier.
		assert.equal(snapshot.scheduled[0]!.targetRetention, 0.82);
		const scheduler = fsrs(generatorParameters({ request_retention: 0.82, enable_fuzz: false, enable_short_term: false }));
		let card = createEmptyCard(new Date(T0));
		card.due = new Date(T0 + REVIEW_DEFAULTS.firstReviewDelayMs);
		const expected = scheduler.next(card, new Date(T0 + DAY), 4 as Grade).card;
		assert.equal(snapshot.scheduled[0]!.stability, expected.stability);
		assert.equal(snapshot.scheduled[0]!.due, expected.due.toISOString());
	});

	it("retains high-confidence interval calibration, error routing and channel", () => {
		const events = [event(3, T0 + DAY), event(1, T0 + 4 * DAY, {
			correct: false, confidence: 95, missClass: "discrimination", confusionPair: ["a", "b"], channel: "spoken",
		})];
		const snapshot = reviewSnapshotFromEvents([node], chats, events, T0 + 4 * DAY);
		const item = snapshot.scheduled[0]!;
		const uncalibrated = reviewSnapshotFromEvents([node], chats,
			events.map((e) => ({ ...e, confidence: undefined })), T0 + 4 * DAY).scheduled[0]!;
		assert.equal(Date.parse(item.due) - (T0 + 4 * DAY),
			(Date.parse(uncalibrated.due) - (T0 + 4 * DAY)) / 2);
		assert.equal(item.lastConfidence, 95);
		assert.equal(item.lastMissClass, "discrimination");
		assert.equal(item.routing, "discrimination");
		assert.deepEqual(item.confusionWith, ["b"]);
		assert.equal(item.lastChannel, "spoken");
		assert.equal(snapshot.overconfident[0]!.id, "a");
		assert.deepEqual(item.language, chats[0]!.language);
	});

	it("excludes future and missing-node events without reordering the input", () => {
		const events = [event(1, T0 + 3 * DAY), event(4, T0 + DAY), event(1, T0 + 2 * DAY, { nodeId: "missing" })];
		const original = structuredClone(events);
		const before = reviewSnapshotFromEvents([node], chats, events, T0 + 2 * DAY);
		assert.equal(before.events.length, 1);
		assert.equal(before.scheduled[0]!.reps, 1);
		assert.equal(before.scheduled[0]!.lapses, 0);
		assert.deepEqual(events, original);
	});
});
