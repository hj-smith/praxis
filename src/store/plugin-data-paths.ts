import * as fs from "node:fs";
import { PLUGIN_ID_PATTERN } from "../core/plugins.ts";
import { dataPath } from "./data-path.ts";

export interface CorePluginDataLocation { directory: string; ids: readonly string[] }

/** One origin-aware mapping shared by backend activation and crash recovery.
 * No package code, filesystem fallback, or old core data participates. */
export function safePluginDataDirectory(communityDirectory: string, id: string, core?: CorePluginDataLocation, create = false): string | null {
	if (!PLUGIN_ID_PATTERN.test(id)) throw new Error("Invalid plugin id");
	const isCore = core?.ids.includes(id) === true;
	const root = dataPath(isCore ? core!.directory : communityDirectory);
	const plugin = dataPath(root, id);
	const directories = isCore ? [root, plugin] : [root, plugin, dataPath(plugin, "data")];
	for (const directory of directories) {
		let stat: fs.Stats;
		try { stat = fs.statSync(directory); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			if (!create) return null;
			fs.mkdirSync(directory, { recursive: directory === root });
			stat = fs.statSync(directory);
		}
		if (!stat.isDirectory()) throw new Error(`Unsafe plugin data directory: ${directory}`);
	}
	return directories.at(-1)!;
}
