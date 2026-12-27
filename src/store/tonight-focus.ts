import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import {
	DEFAULT_TONIGHT_FOCUS,
	defaultTonightState,
	isNightStatus,
	type TonightPlan,
	isValidTonightDate,
	isValidTonightTime,
	reminderTimeToCycleMinutes,
	sanitizeTonightNoteUrl,
	tonightCycleClock,
	type TonightFocusConfig,
	type TonightFocusState,
	type TonightLogStatus,
	type TonightNote,
} from "../core/tonight-focus.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";
import { dataPath, dataWriteTarget } from "./data-path.ts";
import { readJsonIfExists } from "./read-file.ts";

export interface UpdateTonightFocusInput extends TonightPlan {
	title?: string;
	ordinaryAction?: string;
	fallbackAction?: string;
	reminderTime?: string;
	reminderEnabled?: boolean;
}

export function createTonightFocusStore(dataDir: string, legacyDir?: string) {
	const root = path.resolve(dataDir);
	const filePath = () => dataPath(root, "tonight-focus.json");

	function read(nowMs: number = Date.now()): TonightFocusState {
		// Read a pre-P1 ledger until the first private write. Keep the old file intact.
		const current = readJsonIfExists(filePath());
		const raw = (current === undefined && legacyDir
			? readJsonIfExists(dataPath(legacyDir, "tonight-focus.json")) : current) as Partial<TonightFocusState> | undefined;
		if (!raw || typeof raw !== "object") return defaultTonightState(nowMs);
		const rawFocus: Partial<TonightFocusConfig> = (raw.focus && typeof raw.focus === "object") ? raw.focus : {};
		const focus: TonightFocusConfig = {
			mode: rawFocus.mode === "paused" || rawFocus.mode === "released" ? rawFocus.mode : "active",
			reason: typeof rawFocus.reason === "string" ? rawFocus.reason : "",
			reviewDate: rawFocus.reviewDate && isValidTonightDate(rawFocus.reviewDate) ? rawFocus.reviewDate : "",
			muteUntil: typeof rawFocus.muteUntil === "string" && Number.isFinite(Date.parse(rawFocus.muteUntil)) ? rawFocus.muteUntil : "",
			title: typeof rawFocus.title === "string" && rawFocus.title.trim() ? rawFocus.title.trim() : DEFAULT_TONIGHT_FOCUS.title,
			ordinaryAction: typeof rawFocus.ordinaryAction === "string" && rawFocus.ordinaryAction.trim()
				? rawFocus.ordinaryAction.trim()
				: DEFAULT_TONIGHT_FOCUS.ordinaryAction,
			fallbackAction: typeof rawFocus.fallbackAction === "string" && rawFocus.fallbackAction.trim()
				? rawFocus.fallbackAction.trim()
				: DEFAULT_TONIGHT_FOCUS.fallbackAction,
			reminderTime: typeof rawFocus.reminderTime === "string" && isValidTonightTime(rawFocus.reminderTime)
				? rawFocus.reminderTime.trim()
				: DEFAULT_TONIGHT_FOCUS.reminderTime,
			reminderEnabled: typeof rawFocus.reminderEnabled === "boolean" ? rawFocus.reminderEnabled : DEFAULT_TONIGHT_FOCUS.reminderEnabled,
			...(typeof rawFocus.lastRemindedDate === "string" && isValidTonightDate(rawFocus.lastRemindedDate)
				? { lastRemindedDate: rawFocus.lastRemindedDate }
				: {}),
			updatedAt: typeof rawFocus.updatedAt === "string" ? rawFocus.updatedAt : new Date(nowMs).toISOString(),
		};
		const logs: TonightFocusState["logs"] = {};
		if (raw.logs && typeof raw.logs === "object") {
			for (const [day, entry] of Object.entries(raw.logs)) {
				if (!isValidTonightDate(day) || !entry || typeof entry !== "object") continue;
				const st = (entry as { status?: unknown }).status;
				if (!isNightStatus(st)) continue;
				logs[day] = {
					status: st,
					recordedAt: typeof (entry as { recordedAt?: unknown }).recordedAt === "string"
						? (entry as { recordedAt: string }).recordedAt
						: new Date(nowMs).toISOString(),
				};
			}
		}
		const notes: TonightNote[] = Array.isArray(raw.notes)
			? raw.notes.filter((n): n is TonightNote =>
				typeof n === "object" && n !== null && typeof n.id === "string" && typeof n.text === "string",
			)
			: [];
		return { version: 1, focus, logs, notes };
	}

	function write(state: TonightFocusState): void {
		mkdirSync(root, { recursive: true });
		const target = dataWriteTarget(filePath());
		writeFileAtomicSync(target, JSON.stringify(state, null, "\t") + "\n");
	}

	return {
		path: filePath,
		read,
		updateFocus(patch: UpdateTonightFocusInput, nowMs: number = Date.now()): TonightFocusState {
			const state = read(nowMs);
			const next: TonightFocusConfig = { ...state.focus, updatedAt: new Date(nowMs).toISOString() };
			if (patch.title !== undefined) {
				const t = patch.title.trim();
				if (!t) throw new Error("invalid_tonight: title");
				next.title = t.slice(0, 80);
			}
			if (patch.ordinaryAction !== undefined) {
				const a = patch.ordinaryAction.trim();
				if (!a) throw new Error("invalid_tonight: ordinaryAction");
				next.ordinaryAction = a.slice(0, 200);
			}
			if (patch.fallbackAction !== undefined) {
				const f = patch.fallbackAction.trim();
				if (!f) throw new Error("invalid_tonight: fallbackAction");
				next.fallbackAction = f.slice(0, 200);
			}
			if (patch.reminderTime !== undefined) {
				const rt = patch.reminderTime.trim();
				if (!isValidTonightTime(rt)) throw new Error("invalid_tonight: reminderTime");
				if (rt !== next.reminderTime) {
					const { date, cycleMinutes } = tonightCycleClock(nowMs);
					if (next.lastRemindedDate === date && reminderTimeToCycleMinutes(rt) > cycleMinutes) {
						delete next.lastRemindedDate;
					}
				}
				next.reminderTime = rt;
			}
			if (patch.reminderEnabled !== undefined) {
				next.reminderEnabled = Boolean(patch.reminderEnabled);
			}
			if (patch.mode !== undefined) {
				if (!["active", "paused", "released"].includes(patch.mode)) throw new Error("invalid_tonight: mode");
				next.mode = patch.mode;
			}
			if (patch.reason !== undefined) next.reason = patch.reason.trim().slice(0, 200);
			if (patch.reviewDate !== undefined) {
				if (patch.reviewDate && !isValidTonightDate(patch.reviewDate)) throw new Error("invalid_tonight: reviewDate");
				next.reviewDate = patch.reviewDate;
			}
			if (next.mode !== "paused") next.reviewDate = "";
			if (next.mode === "active") next.reason = "";
			if (patch.muteUntil !== undefined) {
				if (patch.muteUntil && !Number.isFinite(Date.parse(patch.muteUntil))) throw new Error("invalid_tonight: muteUntil");
				next.muteUntil = patch.muteUntil ? new Date(patch.muteUntil).toISOString() : "";
			}
			const updated: TonightFocusState = { ...state, focus: next };
			write(updated);
			return updated;
		},
		logDay(status: TonightLogStatus | null, date?: string, nowMs: number = Date.now()): TonightFocusState {
			const targetDate = date ?? tonightCycleClock(nowMs).date;
			if (!isValidTonightDate(targetDate) || targetDate > tonightCycleClock(nowMs).date) throw new Error("invalid_tonight: date");
			const state = read(nowMs);
			const logs = { ...state.logs };
			if (status === null) {
				delete logs[targetDate];
			} else {
				logs[targetDate] = { status, recordedAt: new Date(nowMs).toISOString() };
			}
			const updated: TonightFocusState = { ...state, logs };
			write(updated);
			return updated;
		},
		ackReminder(date?: string, nowMs: number = Date.now()): TonightFocusState {
			const targetDate = date ?? tonightCycleClock(nowMs).date;
			if (!isValidTonightDate(targetDate)) throw new Error("invalid_tonight: date");
			const state = read(nowMs);
			const updated: TonightFocusState = {
				...state,
				focus: { ...state.focus, lastRemindedDate: targetDate, updatedAt: new Date(nowMs).toISOString() },
			};
			write(updated);
			return updated;
		},
		captureNote(
			input: { text: string; url?: string; source?: TonightNote["source"] },
			nowMs: number = Date.now(),
		): { state: TonightFocusState; note: TonightNote } {
			const text = input.text.trim();
			const url = sanitizeTonightNoteUrl(input.url);
			if (!text && !url) throw new Error("invalid_tonight: text");
			const nowIso = new Date(nowMs).toISOString();
			const note: TonightNote = {
				id: `note_${randomUUID()}`,
				text: (text || url!).slice(0, 1000),
				...(url ? { url } : {}),
				source: input.source === "mobile" || input.source === "shortcut" ? input.source : "web",
				createdAt: nowIso,
				updatedAt: nowIso,
			};
			const state = read(nowMs);
			const updated: TonightFocusState = { ...state, notes: [note, ...state.notes] };
			write(updated);
			return { state: updated, note };
		},
		editNote(id: string, text: string, nowMs: number = Date.now()): { state: TonightFocusState; note?: TonightNote } {
			const clean = text.trim();
			if (!clean) throw new Error("invalid_tonight: text");
			const state = read(nowMs);
			const idx = state.notes.findIndex((n) => n.id === id);
			if (idx < 0) return { state };
			const updatedNote: TonightNote = {
				...state.notes[idx]!,
				text: clean.slice(0, 1000),
				updatedAt: new Date(nowMs).toISOString(),
			};
			const notes = [...state.notes];
			notes[idx] = updatedNote;
			const updated: TonightFocusState = { ...state, notes };
			write(updated);
			return { state: updated, note: updatedNote };
		},
		trashNote(id: string, nowMs: number = Date.now()): { state: TonightFocusState; note?: TonightNote } {
			const state = read(nowMs);
			const idx = state.notes.findIndex((n) => n.id === id);
			if (idx < 0) return { state };
			const nowIso = new Date(nowMs).toISOString();
			const updatedNote: TonightNote = { ...state.notes[idx]!, trashedAt: nowIso, updatedAt: nowIso };
			const notes = [...state.notes];
			notes[idx] = updatedNote;
			const updated: TonightFocusState = { ...state, notes };
			write(updated);
			return { state: updated, note: updatedNote };
		},
		restoreNote(id: string, nowMs: number = Date.now()): { state: TonightFocusState; note?: TonightNote } {
			const state = read(nowMs);
			const idx = state.notes.findIndex((n) => n.id === id);
			if (idx < 0) return { state };
			const updatedNote: TonightNote = { ...state.notes[idx]!, updatedAt: new Date(nowMs).toISOString() };
			delete updatedNote.trashedAt;
			const notes = [...state.notes];
			notes[idx] = updatedNote;
			const updated: TonightFocusState = { ...state, notes };
			write(updated);
			return { state: updated, note: updatedNote };
		},
	};
}

// Separate profiles (including temporary test profiles) must never share a ledger.
const profileKey = createHash("sha256").update(PATHS.data).digest("hex").slice(0, 24);
const privateRoot = process.env.LH_TONIGHT_DIR || path.join(
	/* turbopackIgnore: true */ process.env.LOCALAPPDATA || homedir(), ".praxis-private", "tonight", profileKey,
);
export const tonightFocusStore = createTonightFocusStore(privateRoot, PATHS.data);
