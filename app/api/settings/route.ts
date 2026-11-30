/**
 * GET /api/settings — THE user settings record (settings-storage wave,
 * 2026-09-19): the whole delta record at data/settings.json (config.
 * SETTINGS_FILE, via the SettingsStore port). Non-secret by construction —
 * secrets live in auth.json / .env.local and never enter this record.
 *
 *   GET → 200 {settings} (the sanitized delta record — absent keys mean
 *         "factory default", never guessed server-side) or 200
 *         {settings: null} on first boot.
 *
 * Section writes go through PUT /api/settings/[section]; the chat defaults
 * also remain writable via the legacy /api/settings/defaults alias.
 * Resolution to concrete values is the client's/core's job
 * (core/settings-resolution.ts resolveSettings — browser-safe).
 */

import { settingsStore, fileAccessConfigurationError } from "@/src/server";

import { storeFileErrorResponse } from "@/src/store/read-file";
import { settingsFileNotice } from "@/src/store/settings";

export const dynamic = "force-dynamic";

async function getSettings() {
	const fileAccessError = fileAccessConfigurationError();
	const settings = settingsStore.readSettings();
	const settingsNotice = settingsFileNotice();
	return Response.json({ settings, ...(fileAccessError ? { fileAccessError } : {}), ...(settingsNotice ? { settingsNotice } : {}) });
}

export async function GET() {
	try {
		return await getSettings();
	} catch (error) {
		const response = storeFileErrorResponse(error);
		if (response) return response;
		throw error;
	}
}
