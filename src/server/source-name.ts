import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { parseHTML } from "linkedom";
import { comparisonPath, resolvePolicy } from "../agent/tools/file-access.ts";
import { resolveSourcePath } from "../agent/tools/fs-shared.ts";
import { sourceFileLabel } from "../core/source-label.ts";
import { formatSourceDisplayTitle } from "../core/source-study.ts";
import { fileAccessPolicy } from "./file-access.ts";
import { readLibraryDisplayNames } from "./library.ts";

const htmlTitles = new Map<string, { version: string; title: string }>();

function htmlSourceTitle(filePath: string): string {
	if (!/\.html?$/i.test(filePath) || (!isAbsolute(filePath) && !/^~[\\/]/.test(filePath))) return "";
	try {
		const file = resolveSourcePath(filePath, resolvePolicy(fileAccessPolicy()));
		const stat = statSync(file);
		const version = `${stat.mtimeMs}:${stat.size}`;
		const cached = htmlTitles.get(file);
		if (cached?.version === version) return cached.title;
		const { document } = parseHTML(readFileSync(file, "utf8"));
		const titleElement = [...document.querySelectorAll("title")].find((element) => !element.closest("svg"));
		const label = (element: Element | null | undefined) => element?.textContent?.replace(/\s+/g, " ").trim() ?? "";
		const title = label(titleElement) || label(document.querySelector("h1"));
		htmlTitles.set(file, { version, title });
		return title;
	} catch {
		return "";
	}
}

export function sourceDisplayName(filePath: string, libraryNames = readLibraryDisplayNames()): string {
	const name = isAbsolute(filePath) ? libraryNames.get(comparisonPath(filePath)) : undefined;
	const filename = sourceFileLabel(filePath);
	const fallback = formatSourceDisplayTitle(filename);
	return name || htmlSourceTitle(filePath) || fallback || filename;
}

export function sourceDisplayNames(sources: ReadonlyArray<{ id: string; filePath: string }>): Record<string, string> {
	const names = readLibraryDisplayNames();
	return Object.fromEntries(sources.map(({ id, filePath }) => [id, sourceDisplayName(filePath, names)]));
}
