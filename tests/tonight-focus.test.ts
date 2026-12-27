import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { toTonightPayload } from "../src/core/tonight-focus.ts";
import { createTonightFocusStore } from "../src/store/tonight-focus.ts";

describe("Dual-Brain P0: 今晚早睡主卡 + 睡前提醒 + 随手记一句", () => {
	it("默认早睡卡片支持寻常/60秒保底打卡、撤销回未知（不算失败）与全部文案时间可改", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-tonight-"));
		try {
			const store = createTonightFocusStore(dir);
			// 2026-12-27 22:15 Asia/Shanghai (14:15 UTC) — before 22:30 reminder
			const before = Date.parse("2026-12-27T14:15:00.000Z");
			const initial = toTonightPayload(store.read(before), { nowMs: before });
			assert.equal(initial.today, "2026-12-27");
			assert.equal(initial.focus.title, "今晚早睡");
			assert.equal(initial.focus.reminderTime, "22:30");
			assert.equal(initial.todayStatus, null);
			assert.equal(initial.reminderDue, false);

			// 22:35 Asia/Shanghai — reminder becomes due
			const dueMs = Date.parse("2026-12-27T14:35:00.000Z");
			assert.equal(toTonightPayload(store.read(dueMs), { nowMs: dueMs }).reminderDue, true);

			// Tap 60s fallback — done, reminder clears
			const afterFallback = store.logDay("fallback", "2026-12-27", dueMs);
			const payloadFallback = toTonightPayload(afterFallback, { nowMs: dueMs });
			assert.equal(payloadFallback.todayStatus, "fallback");
			assert.equal(payloadFallback.reminderDue, false);

			// Undo back to unknown (null) — never failure
			const afterUndo = store.logDay(null, "2026-12-27", dueMs);
			assert.equal(toTonightPayload(afterUndo, { nowMs: dueMs }).todayStatus, null);

			// Ack reminder suppresses re-fire same evening
			store.ackReminder("2026-12-27", dueMs);
			assert.equal(toTonightPayload(store.read(dueMs), { nowMs: dueMs }).reminderDue, false);

			// Pushing reminderTime later re-arms reminder for that evening
			store.updateFocus({ reminderTime: "22:50", ordinaryAction: "22:45 关灯躺下" }, dueMs);
			const laterMs = Date.parse("2026-12-27T14:55:00.000Z");
			const laterPayload = toTonightPayload(store.read(laterMs), { nowMs: laterMs });
			assert.equal(laterPayload.focus.ordinaryAction, "22:45 关灯躺下");
			assert.equal(laterPayload.reminderDue, true);

			// 凌晨 00:20（2026-12-28 00:20 北京 = 2026-12-27 16:20 UTC）点 60 秒保底，算前一晚 2026-12-27，不占 2026-12-28
			const lateNightMs = Date.parse("2026-12-27T16:20:00.000Z");
			const afterLateTap = store.logDay("fallback", undefined, lateNightMs);
			const latePayload = toTonightPayload(afterLateTap, { nowMs: lateNightMs });
			assert.equal(latePayload.today, "2026-12-27");
			assert.equal(latePayload.todayStatus, "fallback");
			assert.equal(latePayload.reminderDue, false);

			// 次日晚上 2026-12-28 22:55 北京（14:55 UTC）仍为未记录，且正常触发提醒
			const nextEveningMs = Date.parse("2026-12-28T14:55:00.000Z");
			const nextEvening = toTonightPayload(store.read(nextEveningMs), { nowMs: nextEveningMs });
			assert.equal(nextEvening.today, "2026-12-28");
			assert.equal(nextEvening.todayStatus, null);
			assert.equal(nextEvening.reminderDue, true);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("随手记一句支持新建、编辑、软删除与从回收站找回", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-tonight-notes-"));
		try {
			const store = createTonightFocusStore(dir);
			const { note } = store.captureNote({
				text: "晚上 10 点半后不再开新实验讨论",
				url: "https://example.com/sleep",
				source: "shortcut",
			});
			assert.equal(note.source, "shortcut");
			assert.equal(note.url, "https://example.com/sleep");

			const edited = store.editNote(note.id, "22:30 后不再开新任务");
			assert.equal(edited.note?.text, "22:30 后不再开新任务");

			store.trashNote(note.id);
			const activeOnly = toTonightPayload(store.read());
			assert.equal(activeOnly.notes.length, 0);
			assert.equal(activeOnly.trashedCount, 1);

			store.restoreNote(note.id);
			const restored = toTonightPayload(store.read());
			assert.equal(restored.notes.length, 1);
			assert.equal(restored.trashedCount, 0);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
