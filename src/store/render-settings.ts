/**
 * Server-side persistence for the graph render settings (the settings-panel
 * controls): data/render-settings.json — read-modify-write, NOT a ledger.
 *
 * The shape, defaults, and sanitizer live in src/core/render-settings.ts
 * (pure, shared with the client); this module only moves bytes. Whatever
 * comes off disk is sanitized by the caller on load — and we sanitize on
 * write too, so the file can never hold an out-of-range value that would
 * silently shift a slider.
 */

import fs from "node:fs";
import path from "node:path";
import { RENDER_SETTINGS_FILE } from "../../config.ts";
import { DEFAULT_RENDER_SETTINGS, sanitizeRenderSettings, type GraphRenderSettings } from "../core/render-settings.ts";
import { assertGraphFormat, ensureGraphFormat } from "./graph-format.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";
import { readJsonIfExists } from "./read-file.ts";

/** The persisted settings, or null when no file exists yet (first boot). */
export function readRenderSettings(): GraphRenderSettings | null {
	assertGraphFormat();
	const parsed = readJsonIfExists(RENDER_SETTINGS_FILE);
	return parsed === undefined ? null : sanitizeRenderSettings(parsed);
}

/** Persist settings (sanitized). Returns what was written. */
export function writeRenderSettings(raw: unknown): GraphRenderSettings {
	const settings = sanitizeRenderSettings(raw);
	const previous = jsonFields(readJsonIfExists(RENDER_SETTINGS_FILE));
	const stored = {
		...previous,
		...settings,
		regions: { ...jsonFields(previous.regions), ...settings.regions },
		physics: { ...jsonFields(previous.physics), ...settings.physics },
	};
	fs.mkdirSync(path.dirname(RENDER_SETTINGS_FILE), { recursive: true });
	ensureGraphFormat(); // the lazy format stamp (graph-format.ts)
	writeFileAtomicSync(RENDER_SETTINGS_FILE, JSON.stringify(stored, null, "\t"), { allowInPlaceFallback: true });
	return settings;
}

function jsonFields(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export { DEFAULT_RENDER_SETTINGS };
