/**
 * THE FIRST-PAINT THEME (theme wave, 2026-11-04): what app/layout.tsx puts
 * on <html> before any client code runs — the record's appearance, the
 * active theme (a preset or an imported file; Default when the id is gone)
 * and its color variables with every override applied. Read the record
 * and only the selected custom file (the layout calls connection()
 * first, so this never bakes into a prerender).
 */

import { activeThemeVars, isBuiltinThemeId, modeThemeId, resolveTheme, type AppearanceSettings, type Theme } from "../core";
import { themeStore } from "../store/themes.ts";
import { readSettings } from "../store/settings.ts";
import { StoreFileError } from "../store/read-file.ts";

/** Everything the layout needs for a flash-free first paint. */
export interface ThemeBoot {
	appearance: AppearanceSettings | undefined;
	theme: Theme;
	/** The CSS variables for <html style>. */
	vars: Record<string, string>;
}

/** Read the record and selected custom file; resolve the active theme and its vars. */
function displayOnly<T>(read: () => T, unreadable: T): T {
	try {
		return read();
	} catch (error) {
		if (error instanceof StoreFileError) return unreadable;
		throw error;
	}
}

export function readThemeBoot(): ThemeBoot {
	// First paint only: a broken settings or theme file shows the factory
	// look here and its reason in Settings; nothing is written back.
	const appearance = displayOnly(() => readSettings()?.appearance, undefined);
	const id = modeThemeId(appearance);
	const custom = id && !isBuiltinThemeId(id) ? displayOnly(() => themeStore.readTheme(id), null) : null;
	const theme = resolveTheme(id, custom ? [custom] : [], appearance);
	return { appearance, theme, vars: activeThemeVars(theme, appearance) };
}
