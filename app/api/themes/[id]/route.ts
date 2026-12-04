import { builtinThemeCatalog, DEFAULT_THEME_ID, isBuiltinThemeId, isThemeId, parseThemeFile } from "@/src/core";
import { readSettingsRecord, storeFileErrorResponse, themeStore, writeSettingsRecord } from "@/src/server";

export const dynamic = "force-dynamic";

type ThemeContext = { params: Promise<{ id: string }> };

export async function DELETE(request: Request, { params }: ThemeContext) {
	const { id } = await params;
	const purge = new URL(request.url).searchParams.get("purge") === "1";
	try {
		const record = readSettingsRecord() ?? { version: 1 };
		const appearance = { ...record.appearance };
		const builtin = isBuiltinThemeId(id);
		const theme = builtin
			? [...builtinThemeCatalog(appearance), ...builtinThemeCatalog(appearance, true)].find((t) => t.id === id)
			: themeStore.readTheme(id, true);
		if (!theme) return Response.json({ error: `unknown theme "${id}"` }, { status: 404 });
		if (purge) {
			if (builtin) {
				if (!appearance.hiddenBuiltinThemes?.includes(id)) return Response.json({ error: "Theme is not in the recycle bin" }, { status: 400 });
				appearance.hiddenBuiltinThemes = appearance.hiddenBuiltinThemes.filter(entry => entry !== id);
				appearance.purgedBuiltinThemes = [...(appearance.purgedBuiltinThemes ?? []), id];
				delete appearance.builtinOverrides?.[id];
				return Response.json({ theme, settings: writeSettingsRecord({ ...record, appearance }) });
			}
			if (!theme.trashedAt) return Response.json({ error: `"${id}" is not in the recycle bin` }, { status: 400 });
			themeStore.purgeTheme(id);
			return Response.json({ theme, settings: { ...record, appearance } });
		}
		if (builtin) {
			appearance.hiddenBuiltinThemes = [...new Set([...(appearance.hiddenBuiltinThemes ?? []), id])];
		}
		if (appearance.theme === id) appearance.theme = DEFAULT_THEME_ID;
		const settings = builtin || record.appearance?.theme === id
			? writeSettingsRecord({ ...record, appearance })
			: { ...record, appearance };
		if (!builtin) themeStore.deleteTheme(id);
		return Response.json({ theme, settings });
	} catch (error) {
		return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
	}
}

export async function PUT(request: Request, { params }: ThemeContext) {
	const { id } = await params;
	const record = readSettingsRecord() ?? { version: 1 };
	const appearance = { ...record.appearance };
	const builtin = isBuiltinThemeId(id);
	if (!isThemeId(id)) return Response.json({ error: "unknown theme" }, { status: 404 });
	let theme;
	try {
		theme = builtin ? builtinThemeCatalog(appearance).find(t => t.id === id) : themeStore.readTheme(id);
	} catch (error) {
		if (!storeFileErrorResponse(error)) throw error;
		theme = themeStore.listThemes().find(t => t.id === id);
	}
	if (!theme) return Response.json({ error: "unknown theme " + id }, { status: 404 });
	const body = await request.json().catch(() => null);
	const parsed = parseThemeFile(builtin ? { ...theme, colors: body?.colors } : body, theme.colors);
	if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
	if (builtin) {
		appearance.builtinOverrides = { ...appearance.builtinOverrides, [id]: parsed.theme.colors };
		const settings = writeSettingsRecord({ ...record, appearance });
		return Response.json({ theme: builtinThemeCatalog(appearance).find((t) => t.id === id), settings });
	}
	themeStore.writeTheme(id, parsed.theme);
	return Response.json({ theme: { ...parsed.theme, id, builtin: false }, settings: { ...record, appearance } });
}
