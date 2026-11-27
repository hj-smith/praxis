import { test } from "node:test";
import assert from "node:assert/strict";
import { onTimeStats } from "../src/core/review.ts";

test("due windows include missed and pending, excluding new cards and adjacent days", () => {
 const ms = (value: string) => Date.parse(`2026-11-${value}+08:00`);
 const log = [
  { nodeId: "a", due: ms("09T00:00:00"), doneAt: ms("09T23:00:00") },
  { nodeId: "b", due: ms("10T10:00:00"), doneAt: ms("11T11:00:00") },
  { nodeId: "c", due: ms("11T00:00:00") },
  { nodeId: "d", due: ms("15T08:00:00") },
  { nodeId: "e", due: ms("08T23:59:59.999") },
 ];
 assert.deepEqual(onTimeStats(log, ms("09T00:00:00"), ms("16T00:00:00"), ms("15T10:00:00")), { on_time: 1, late: 1, missed: 1, pending: 1, rate: 1/3 });
 assert.equal(onTimeStats([], 0, Infinity, 0).rate, null);
});
