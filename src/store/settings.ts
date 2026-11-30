/**
 * Server-side persistence for THE user settings record (settings-storage
 * wave, 2026-09-19): data/settings.json (config.SETTINGS_FILE), under the
 * LH_DATA_DIR seam — read-modify-write, NOT a ledger. Non-secret product
 * preferences only; secrets stay in auth.json / .env.local.
 *
 * This adapter OWNS the lazy migrations:
 *  1. schema-version bumps (CURRENT_SETTINGS_VERSION) slot in here — the
 *     chain is empty today (v1 is the first shape); pure additions never
 *     bump, so an up-to-date file is always a no-op pass-through.
 *    (The legacy default-settings.json fold died with the chat section —
 *     per-session models, owner 2026-09-28.)
 *
 * Everything off disk is sanitized (core/settings.ts) before it reaches a
 * caller; everything written was already validated by the routes
 * (settings-body.ts) and is sanitized here again — the file can never hold
 * a value that would silently shift a knob.
 */

import fs from "node:fs";
import path from "node:path";
import { SETTINGS_FILE } from "../../config.ts";
import {
	sanitizeUserSettings,
	type UserSettings,
} from "../core/settings.ts";
import type { SettingsStore } from "../core/ports.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";
import { parseStoreJson, readTextIfExists, StoreFileError } from "./read-file.ts";
import { parseFileAccessSettings, type FileAccessSettingsResult } from "../core/file-access.ts";

const FILE_ACCESS_ERROR = "File-access configuration cannot be read reliably. Learner-file access is blocked. Repair File access in Settings → Agent → Tools.";

/** Report malformed file-access preferences without exposing their contents. */
function fileAccessFromRecord(raw: unknown): FileAccessSettingsResult {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: FILE_ACCESS_ERROR };
	const agent = (raw as Record<string, unknown>).agent;
	if (agent === undefined) return { ok: true, settings: { restricted: false, folders: [] } };
	if (!agent || typeof agent !== "object" || Array.isArray(agent)) return { ok: false, error: FILE_ACCESS_ERROR };
	const value = (agent as Record<string, unknown>).fileAccess;
	if (value === undefined) return { ok: true, settings: { restricted: false, folders: [] } };
	const parsed = parseFileAccessSettings(value);
	return parsed.ok ? parsed : { ok: false, error: `${FILE_ACCESS_ERROR} ${parsed.error}` };
}

let notice: string | null = null;

/** Why the app is on factory settings right now, until the next save. */
export function settingsFileNotice(): string | null {
	return notice;
}

function beijingStamp(): string {
	const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
		timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
		hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
	}).formatToParts(new Date()).map((p) => [p.type, p.value]));
	return `${parts.year}${parts.month}${parts.day}-${parts.hour}${parts.minute}${parts.second}`;
}

let copiedFor = "";

/** settings.json as JSON, or undefined when there is none. Every page reads
 *  settings, so content that cannot be parsed would take the whole app down.
 *  Instead a byte-for-byte copy is kept next to it, the app runs on factory
 *  settings, and Settings says where the copy is. Read errors (permissions,
 *  a directory in its place) are still reported as they are. */
function readSettingsJson(): unknown | undefined {
	const text = readTextIfExists(SETTINGS_FILE);
	if (text === undefined) return undefined;
	let problem: StoreFileError;
	try {
		const raw = parseStoreJson(SETTINGS_FILE, text);
		if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) return raw;
		problem = new StoreFileError(SETTINGS_FILE, "不是 JSON 对象");
	} catch (error) {
		if (!(error instanceof StoreFileError)) throw error;
		problem = error;
	}
	if (copiedFor !== text) {
		// The page renderer and the API routes are separate module instances:
		// reuse a copy that already holds exactly these bytes.
		const dir = path.dirname(SETTINGS_FILE);
		const bytes = fs.readFileSync(SETTINGS_FILE);
		const existing = fs.readdirSync(dir).find((name) => name.startsWith("settings.坏-") && fs.readFileSync(path.join(dir, name)).equals(bytes));
		if (existing) {
			copiedFor = text;
			notice = `${problem.message}。原文件已原样另存为 ${path.join(dir, existing)}，现在用的是出厂设置；改好后把它改回 settings.json 即可恢复。`;
			return undefined;
		}
		const stamp = beijingStamp();
		let copy = path.join(path.dirname(SETTINGS_FILE), `settings.坏-${stamp}.json`);
		for (let n = 2; fs.existsSync(copy); n++) copy = path.join(path.dirname(SETTINGS_FILE), `settings.坏-${stamp}-${n}.json`);
		fs.copyFileSync(SETTINGS_FILE, copy, fs.constants.COPYFILE_EXCL);
		copiedFor = text;
		notice = `${problem.message}。原文件已原样另存为 ${copy}，现在用的是出厂设置；改好后把它改回 settings.json 即可恢复。`;
	}
	return undefined;
}

export function readFileAccessSettings(): FileAccessSettingsResult {
	try {
		const text = readTextIfExists(SETTINGS_FILE);
		return text === undefined
			? { ok: true, settings: { restricted: false, folders: [] } }
			: fileAccessFromRecord(parseStoreJson(SETTINGS_FILE, text));
	} catch (error) {
		return { ok: false, error: `${FILE_ACCESS_ERROR} ${error instanceof Error ? error.message : String(error)}` };
	}
}

/** The persisted record, or null when none exists (first boot). Runs the
 *  migration chain on every read — cheap: a no-op file check when current. */
export function readSettings(): UserSettings | null {
	const raw = readSettingsJson();
	if (raw === undefined) return null;
	const record = sanitizeUserSettings(raw);
	if (!record) throw new StoreFileError(SETTINGS_FILE, "不是 JSON 对象");
	// Version chain (empty today): a future v2 migration slots in here —
	// `if (record.version > CURRENT_SETTINGS_VERSION) …`. Unknown NEWER
	// versions pass through untouched (the sanitizer preserved unknowns).
	return record;
}

/** Persist the record (sanitized). Returns what was written. */
export function writeSettings(raw: unknown): UserSettings {
	const settings = sanitizeUserSettings(raw);
	if (!settings) throw new Error("settings record must be a JSON object");
	const previous = readSettingsJson();
	const previousPolicy = (previous as { agent?: { fileAccess?: unknown } } | undefined)?.agent?.fileAccess;
	// Leave an unedited malformed policy on disk so the strict reader can
	// keep reporting it. The returned settings only contain validated values.
	const persisted = previousPolicy !== undefined && settings.agent?.fileAccess === undefined && !fileAccessFromRecord(previous).ok
		? { ...settings, agent: { ...settings.agent, fileAccess: previousPolicy } }
		: settings;
	fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
	writeFileAtomicSync(SETTINGS_FILE, JSON.stringify(persisted, null, "\t"), { allowInPlaceFallback: true });
	notice = null;
	return settings;
}

/** The typed adapter (core/ports.ts SettingsStore), for the composition root. */
export const settingsStore: SettingsStore = {
	readSettings,
	writeSettings,
};
