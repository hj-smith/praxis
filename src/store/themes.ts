/**
 * The custom-theme STORE (theme wave, 2026-11-04): `<id>.json` files under
 * config.THEMES_DIR behind the core ThemeStore port. Files are re-validated
 * on read, and ids follow the slug grammar so a crafted id cannot leave
 * the directory.
 */

import fs from "node:fs";
import path from "node:path";
import { THEMES_DIR } from "../../config.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "./atomic-write.ts";
import { readJsonIfExists, StoreFileError } from "./read-file.ts";
import type { ThemeStore } from "../core/ports.ts";
import { isBuiltinThemeId, isThemeId, sanitizeThemeFile, type Theme, type ThemeFile } from "../core/themes.ts";

function fileFor(id: string): string {
	return path.join(/* turbopackIgnore: true */ THEMES_DIR, `${id}.json`);
}

function read(id: string): Theme | null {
	if (!isThemeId(id) || isBuiltinThemeId(id)) return null;
	const file = fileFor(id);
	const raw = readJsonIfExists(file);
	if (raw === undefined) return null;
	const theme = sanitizeThemeFile(raw);
	if (theme === null) throw new StoreFileError(file, "内容格式不对");
	return { ...theme, id, builtin: false };
}

/** The disk ThemeStore: one `<id>.json` per imported theme under THEMES_DIR. */
export const themeStore: ThemeStore = {
	listThemes(): Theme[] {
		let names: string[];
		try {
			names = fs.readdirSync(THEMES_DIR);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw new StoreFileError(THEMES_DIR, error instanceof Error ? error.message : String(error));
		}
		return names
			.filter((n) => n.endsWith(".json"))
			.flatMap((n) => {
				try {
					const theme = read(n.slice(0, -".json".length));
					return theme === null ? [] : [theme];
				} catch (error) {
					if (error instanceof StoreFileError) return [];
					throw error;
				}
			})
			.sort((a, b) => a.id.localeCompare(b.id));
	},

	readTheme: read,

	writeTheme(id: string, theme: ThemeFile): void {
		if (!isThemeId(id) || isBuiltinThemeId(id)) throw new Error(`Invalid custom theme id "${id}"`);
		fs.mkdirSync(THEMES_DIR, { recursive: true });
		const file: ThemeFile = { name: theme.name, mode: theme.mode, colors: theme.colors };
		writeFileAtomicSync(fileFor(id), `${JSON.stringify(file, null, "\t")}\n`);
	},

	deleteTheme(id: string): void {
		if (!isThemeId(id) || isBuiltinThemeId(id)) return;
		fs.rmSync(fileFor(id), { force: true });
		removeLeftoverTemps(fileFor(id));
	},
};
