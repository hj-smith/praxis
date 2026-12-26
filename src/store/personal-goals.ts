import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import {
	isValidGoalDate,
	sanitizeCreateGoalInput,
	sanitizeUpdateGoalInput,
	shanghaiClock,
	type CreatePersonalGoalInput,
	type PersonalGoal,
	type UpdatePersonalGoalInput,
} from "../core/personal-goals.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";
import { dataPath, dataWriteTarget } from "./data-path.ts";
import { readJsonIfExists } from "./read-file.ts";

interface PersonalGoalsFile {
	version: 1;
	goals: PersonalGoal[];
}

export function createPersonalGoalsStore(dataDir: string) {
	const root = path.resolve(dataDir);
	const filePath = () => dataPath(root, "personal-goals.json");

	function readAll(): PersonalGoal[] {
		const raw = readJsonIfExists(filePath()) as Partial<PersonalGoalsFile> | undefined;
		if (!raw || !Array.isArray(raw.goals)) return [];
		return raw.goals.filter((item): item is PersonalGoal =>
			typeof item === "object" && item !== null && typeof item.id === "string" && typeof item.title === "string",
		);
	}

	function writeAll(goals: PersonalGoal[]): void {
		mkdirSync(root, { recursive: true });
		const target = dataWriteTarget(filePath());
		const payload: PersonalGoalsFile = { version: 1, goals };
		writeFileAtomicSync(target, JSON.stringify(payload, null, "\t") + "\n");
	}

	return {
		path: filePath,
		list(options: { includeTrashed?: boolean } = {}): PersonalGoal[] {
			const goals = readAll();
			return options.includeTrashed ? goals : goals.filter((goal) => !goal.trashedAt);
		},
		get(id: string): PersonalGoal | undefined {
			return readAll().find((goal) => goal.id === id);
		},
		create(rawInput: CreatePersonalGoalInput, nowMs: number = Date.now()): PersonalGoal {
			const clean = sanitizeCreateGoalInput(rawInput);
			const nowIso = new Date(nowMs).toISOString();
			const goal: PersonalGoal = {
				id: `goal_${randomUUID()}`,
				title: clean.title,
				category: clean.category ?? "habit",
				reminderTime: clean.reminderTime ?? "21:00",
				repeat: clean.repeat ?? "daily",
				daysOfWeek: clean.daysOfWeek ?? [0, 1, 2, 3, 4, 5, 6],
				...(clean.note ? { note: clean.note } : {}),
				actionKind: clean.actionKind ?? (clean.category === "language" ? "language_chat" : "checkin"),
				...(clean.actionTarget ? { actionTarget: clean.actionTarget } : {}),
				reminderEnabled: clean.reminderEnabled ?? true,
				paused: false,
				checkins: [],
				createdAt: nowIso,
				updatedAt: nowIso,
			};
			const goals = readAll();
			goals.push(goal);
			writeAll(goals);
			return goal;
		},
		update(id: string, rawPatch: UpdatePersonalGoalInput, nowMs: number = Date.now()): PersonalGoal | undefined {
			const patch = sanitizeUpdateGoalInput(rawPatch);
			const goals = readAll();
			const index = goals.findIndex((goal) => goal.id === id);
			if (index < 0) return undefined;
			const current = goals[index]!;
			const next: PersonalGoal = {
				...current,
				...(patch.title === undefined ? {} : { title: patch.title }),
				...(patch.category === undefined ? {} : { category: patch.category }),
				...(patch.reminderTime === undefined ? {} : { reminderTime: patch.reminderTime }),
				...(patch.repeat === undefined ? {} : { repeat: patch.repeat }),
				...(patch.daysOfWeek === undefined ? {} : { daysOfWeek: patch.daysOfWeek }),
				...(patch.actionKind === undefined ? {} : { actionKind: patch.actionKind }),
				...(patch.reminderEnabled === undefined ? {} : { reminderEnabled: patch.reminderEnabled }),
				...(patch.paused === undefined ? {} : { paused: patch.paused }),
				updatedAt: new Date(nowMs).toISOString(),
			};
			if (patch.note !== undefined) {
				if (patch.note) next.note = patch.note;
				else delete next.note;
			}
			if (patch.actionTarget !== undefined) {
				if (patch.actionTarget) next.actionTarget = patch.actionTarget;
				else delete next.actionTarget;
			}
			// If the user changed the reminder time to a later time today, allow re-reminding today.
			if (patch.reminderTime !== undefined && patch.reminderTime !== current.reminderTime) {
				const { date, time } = shanghaiClock(nowMs);
				if (next.lastRemindedDate === date && next.reminderTime > time) {
					delete next.lastRemindedDate;
				}
			}
			goals[index] = next;
			writeAll(goals);
			return next;
		},
		togglePause(id: string, paused?: boolean, nowMs: number = Date.now()): PersonalGoal | undefined {
			const goals = readAll();
			const index = goals.findIndex((goal) => goal.id === id);
			if (index < 0) return undefined;
			const current = goals[index]!;
			const nextPaused = paused === undefined ? !current.paused : paused;
			const next: PersonalGoal = {
				...current,
				paused: nextPaused,
				updatedAt: new Date(nowMs).toISOString(),
			};
			goals[index] = next;
			writeAll(goals);
			return next;
		},
		checkin(
			id: string,
			date?: string,
			done: boolean = true,
			nowMs: number = Date.now(),
		): PersonalGoal | undefined {
			const targetDate = date ?? shanghaiClock(nowMs).date;
			if (!isValidGoalDate(targetDate)) throw new Error("invalid_goal: date");
			const goals = readAll();
			const index = goals.findIndex((goal) => goal.id === id);
			if (index < 0) return undefined;
			const current = goals[index]!;
			const set = new Set(current.checkins);
			if (done) set.add(targetDate);
			else set.delete(targetDate);
			const next: PersonalGoal = {
				...current,
				checkins: [...set].sort(),
				updatedAt: new Date(nowMs).toISOString(),
			};
			goals[index] = next;
			writeAll(goals);
			return next;
		},
		markReminded(
			ids: readonly string[],
			date?: string,
			nowMs: number = Date.now(),
		): PersonalGoal[] {
			const targetDate = date ?? shanghaiClock(nowMs).date;
			if (!isValidGoalDate(targetDate)) throw new Error("invalid_goal: date");
			const targetSet = new Set(ids);
			const goals = readAll();
			const updated: PersonalGoal[] = [];
			let changed = false;
			for (let i = 0; i < goals.length; i++) {
				const current = goals[i]!;
				if (!targetSet.has(current.id) || current.trashedAt) continue;
				if (current.lastRemindedDate !== targetDate) {
					const next: PersonalGoal = {
						...current,
						lastRemindedDate: targetDate,
						updatedAt: new Date(nowMs).toISOString(),
					};
					goals[i] = next;
					updated.push(next);
					changed = true;
				} else {
					updated.push(current);
				}
			}
			if (changed) writeAll(goals);
			return updated;
		},
		trash(id: string, nowMs: number = Date.now()): PersonalGoal | undefined {
			const goals = readAll();
			const index = goals.findIndex((goal) => goal.id === id);
			if (index < 0) return undefined;
			const current = goals[index]!;
			const nowIso = new Date(nowMs).toISOString();
			const next: PersonalGoal = {
				...current,
				trashedAt: current.trashedAt ?? nowIso,
				updatedAt: nowIso,
			};
			goals[index] = next;
			writeAll(goals);
			return next;
		},
		restore(id: string, nowMs: number = Date.now()): PersonalGoal | undefined {
			const goals = readAll();
			const index = goals.findIndex((goal) => goal.id === id);
			if (index < 0) return undefined;
			const next: PersonalGoal = {
				...goals[index]!,
				updatedAt: new Date(nowMs).toISOString(),
			};
			delete next.trashedAt;
			goals[index] = next;
			writeAll(goals);
			return next;
		},
		purge(id: string): boolean {
			const goals = readAll();
			const target = goals.find((goal) => goal.id === id);
			if (!target) return false;
			if (!target.trashedAt) throw new Error("goal_not_trashed");
			writeAll(goals.filter((goal) => goal.id !== id));
			return true;
		},
	};
}

export const personalGoalsStore = createPersonalGoalsStore(PATHS.data);
