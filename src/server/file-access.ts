/** Current optional learner-source preferences, wired by the server
 * composition root into the #157 policy seam. Mandatory #421 protection
 * stays in fs-shared; do NOT add a whole data/userData denial here. */
import os from "node:os";
import path from "node:path";
import { isFileAccessFolder, type FileAccessDiagnostic, type FileAccessFolderIssue } from "../core/file-access.ts";
import { resolveAllowedFolder, type FileAccessPolicy } from "../agent/tools/file-access.ts";
import { readFileAccessSettings } from "../store/settings.ts";

export function expandFolder(folder: string, home: string = os.homedir()): string {
	if (!isFileAccessFolder(folder)) throw new Error("Invalid file-access folder: expected an absolute path or ~/folder");
	if (folder === "~") return home;
	if (folder.startsWith("~/")) return path.join(home, folder.slice(2));
	if (!path.isAbsolute(folder)) throw new Error("Invalid file-access folder for this server filesystem");
	return path.resolve(folder);
}

export function fileAccessPolicy(): FileAccessPolicy {
	const result = readFileAccessSettings();
	if (!result.ok) {
		if (result.unreadable) throw new Error(result.error);
		return { restricted: false, folders: [] };
	}
	const { restricted, folders } = result.settings;
	return {
		restricted,
		folders: folders.flatMap(value => {
			try { return [expandFolder(value.trim())]; }
			catch { return []; } // These rows remain visible with their reason in Settings.
		}),
	};
}

export function fileAccessConfigurationError(): FileAccessDiagnostic | null {
	const result = readFileAccessSettings();
	if (!result.ok) return result.error;
	const issues: FileAccessFolderIssue[] = [];
	for (const [index, folder] of result.settings.folders.entries()) {
		try { resolveAllowedFolder(expandFolder(folder.trim())); }
		catch (error) { issues.push({ index, reason: error instanceof Error ? error.message : String(error) }); }
	}
	return issues.length ? issues : null;
}
