import assert from "node:assert/strict";
import { it } from "node:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultTonightState, toTonightPayload } from "../src/core/tonight-focus.ts";
import { summarizeNights } from "../src/core/tonight-review.ts";
import { createTonightFocusStore } from "../src/store/tonight-focus.ts";

const now = Date.parse("2027-01-03T00:20:00+08:00");
function fixture() {
	const dir = mkdtempSync(path.join(tmpdir(), "praxis-review-"));
	return createTonightFocusStore(path.join(dir, "private"), dir);
}

it("P0 旧账只读，跨年补记，未知、没做和休息分别统计，撤回后重读", () => {
	const store = fixture();
	const old = defaultTonightState(now);
	old.logs["2026-12-20"] = { status: "ordinary", recordedAt: new Date(now).toISOString() };
	const legacy = path.resolve(store.path(), "../../tonight-focus.json");
	writeFileSync(legacy, JSON.stringify(old));
	const payload = () => toTonightPayload(store.read(now), { nowMs: now });
	assert.equal(payload().historyDays?.[0]?.status, "ordinary");
	assert.equal(payload().today, "2027-01-02");
	assert.equal(payload().historyDays?.length, 14);
	assert.equal(payload().recentDays.length, 7);
	assert.equal(summarizeNights(payload().recentDays).unknown, 7);
	const sample = ["ordinary", "fallback", "partial", "missed", "exempt", null, "fallback"] as const;
	for (const [index, date] of payload().recentDays.entries()) store.logDay(sample[index]!, date.date, now);
	const { known, done, unknown, exempt, partial, missed } = summarizeNights(payload().recentDays);
	assert.deepEqual({ known, done, unknown, exempt, partial, missed }, { known: 5, done: 3, unknown: 1, exempt: 1, partial: 1, missed: 1 });
	assert.equal(summarizeNights(payload().historyDays!).done, 4);
	assert.equal(payload().todayStatus, "fallback");
	store.logDay(null, "2026-12-28", now);
	assert.equal(summarizeNights(payload().recentDays).done, 2);
	assert.throws(() => store.logDay("ordinary", "2026-02-29", now), /date/);
	assert.throws(() => store.logDay("ordinary", "2027-01-03", now), /date/);
	assert.equal(readFileSync(legacy, "utf8"), JSON.stringify(old));
	assert.equal(toTonightPayload(store.read(), { nowMs: now + 280 * 60000 }).today, "2027-01-03");
});

it("暂停和放下后不自动复启，24 小时静默精确过期，保留原时间与笔记", () => {
	const store = fixture();
	const snapshot = (nowMs = now) => toTonightPayload(store.read(nowMs), { nowMs });
	assert.equal(snapshot().reminderDue, true);
	store.updateFocus({ mode: "paused", reason: "出差", reviewDate: "2027-02-02" }, now);
	store.captureNote({ text: "local only" }, now);
	assert.equal(snapshot(now + 40 * 86400000).reminderDue, false);
	assert.equal(snapshot().focus.reason, "出差");
	store.updateFocus({ mode: "released" }, now);
	assert.equal(snapshot().focus.reviewDate, "");
	assert.equal(snapshot().reminderDue, false);
	store.updateFocus({ mode: "active", muteUntil: new Date(now + 86400000).toISOString() }, now);
	assert.equal(snapshot(now + 86400000 - 1).reminderDue, false);
	assert.equal(snapshot(now + 86400000).reminderDue, true);
	assert.equal(snapshot().focus.reminderTime, "22:30");
	assert.equal(snapshot().notes[0]?.text, "local only");
	assert.throws(() => store.updateFocus({ mode: "paused", reviewDate: "2027-02-29" }, now));
	assert.equal(snapshot().focus.mode, "active");
});
