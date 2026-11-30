/** Non-secret, user-wide learner-source preferences. Absence means OFF;
 * an explicitly restricted empty list means no learner-source access. */
export interface FileAccessSettings {
	restricted: boolean;
	folders: string[];
}

/** Portable syntax for the editor/parser. The server additionally checks
 * whether a path is absolute on ITS filesystem before enforcing it. */
export function isFileAccessFolder(folder: string): boolean {
	return !folder.includes("\0") && (folder === "~" || folder.startsWith("~/") || folder.startsWith("/") || /^[A-Za-z]:[\\/]/.test(folder) || folder.startsWith("\\\\"));
}

export type FileAccessSettingsResult =
	| { ok: true; settings: FileAccessSettings }
	| { ok: false; error: string };

export interface FileAccessFolderIssue {
	index: number;
	reason: string;
}

/** A settings read may report a record error or issues with individual folders. */
export type FileAccessDiagnostic = string | FileAccessFolderIssue[];
export function parseFileAccessSettings(raw: unknown): FileAccessSettingsResult {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "fileAccess must be an object" };
	const { restricted = false, folders = [] } = raw as Record<string, unknown>;
	if (typeof restricted !== "boolean") return { ok: false, error: "fileAccess.restricted must be a boolean" };
	if (!Array.isArray(folders) || !folders.every((folder): folder is string => typeof folder === "string")) {
		return { ok: false, error: "fileAccess.folders must be an array of strings" };
	}
	return { ok: true, settings: { restricted, folders } };
}
