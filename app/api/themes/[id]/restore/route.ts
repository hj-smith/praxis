import { builtinThemeCatalog, isBuiltinThemeId } from "@/src/core";
import { readSettingsRecord, themeStore, writeSettingsRecord } from "@/src/server";

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const record = readSettingsRecord() ?? { version: 1 };
	const appearance = { ...record.appearance };
	if (isBuiltinThemeId(id)) {
		const theme = builtinThemeCatalog(appearance, true).find((t) => t.id === id);
		if (!theme) return Response.json({ error: `unknown trashed theme "${id}"` }, { status: 404 });
		appearance.hiddenBuiltinThemes = appearance.hiddenBuiltinThemes?.filter((hidden) => hidden !== id);
		return Response.json({ theme, settings: writeSettingsRecord({ ...record, appearance }) });
	}
	const theme = themeStore.readTheme(id, true);
	if (!theme?.trashedAt) return Response.json({ error: `unknown trashed theme "${id}"` }, { status: 404 });
	themeStore.restoreTheme(id);
	return Response.json({ theme: themeStore.readTheme(id), settings: { ...record, appearance } });
}
