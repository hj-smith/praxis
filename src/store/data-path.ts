import path from "node:path";
import { realpathSync } from "node:fs";

/** Validate the lexical path before touching the filesystem. Data-directory links
 * are trusted configuration and may point to a different disk. */
export function dataPath(directory: string, ...parts: string[]): string {
	const root = path.resolve(/* turbopackIgnore: true */ directory);
	const file = path.resolve(/* turbopackIgnore: true */ root, ...parts);
	const relative = path.relative(root, file);
	if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
		throw new Error("Path is outside the data directory");
	}
	return file;
}

/** Replace the target of an existing file link with an atomic rename. */
export function dataWriteTarget(file: string): string {
	try { return realpathSync(/* turbopackIgnore: true */ file); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return file;
		throw error;
	}
}
