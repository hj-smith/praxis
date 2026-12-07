/** Parser dispatch by extension. Plain-text formats share the text decoder. */
const TEXT_FORMATS = ["txt", "md", "markdown", "rst", "org", "adoc", "tex", "html", "htm"];
const OFFICE_FORMATS = ["docx", "epub", "xlsx", "pptx"];
export const IMPORT_ACCEPT = [...TEXT_FORMATS, "pdf", ...OFFICE_FORMATS].map((name) => `.${name}`).join(",");

export function notesFileFormat(filename: string): "text" | "pdf" | "office" | undefined {
	const dot = filename.lastIndexOf(".");
	if (dot < 0) return undefined;
	const extension = filename.slice(dot + 1).toLowerCase();
	if (extension === "pdf") return "pdf";
	if (TEXT_FORMATS.includes(extension)) return "text";
	if (OFFICE_FORMATS.includes(extension)) return "office";
}

/** Contributor's relative-path contract: identity only, never a disk path.
 * Chromium may serialize the basename or the full webkitRelativePath. */
export function validNotesPath(path: string, filename: string): boolean {
	const parts = path.split("/");
	return parts.every((part) => part !== "" && part !== "." && part !== "..")
		&& (parts.at(-1) === filename || path === filename);
}
