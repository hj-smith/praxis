import { directoryReferencePath } from "@/src/core";

export const LIBRARY_OPEN_EVENT = "lh-library-open";
export const LIBRARY_DROP_EVENT = "lh-library-drop";

export function openLibrary() {
	window.dispatchEvent(new CustomEvent(LIBRARY_OPEN_EVENT));
}

export function offerLibraryPaths(paths: string[]) {
	window.dispatchEvent(new CustomEvent(LIBRARY_DROP_EVENT, { detail: { paths } }));
}

/** Only a mounted home host changes drops from attachments to library choices. */
export function offerHomeLibraryPaths(paths: string[]): boolean {
	if (!document.querySelector("[data-library-home]")) return false;
	offerLibraryPaths(paths);
	return true;
}

export function pastedLibraryPaths(text: string): string[] {
	return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
		.map((line) => line.replace(/^(["'`])(.*)\1$/, "$2"));
}

export function droppedLibraryPaths(transfer: DataTransfer): string[] {
	if (!Array.from(transfer.types).includes("Files")) return pastedLibraryPaths(transfer.getData("text/plain"));
	const resolve = window.lh?.getPathForFile;
	if (!resolve) return [];
	const entries = Array.from(transfer.items).filter((item) => item.kind === "file");
	return Array.from(transfer.files).map((file, index) => {
		const path = resolve(file);
		return entries[index]?.webkitGetAsEntry()?.isDirectory ? directoryReferencePath(path) : path;
	});
}
