"use client";
import { useT } from "@/lib/i18n";

import { useEffect, useRef, useState } from "react";
import { FileSymlinkIcon, XIcon } from "lucide-react";
import { directoryReferencePath, quoteFilePath } from "@/src/core";
import { appendToPrimaryInput } from "@/components/dictation";
import { INSERT_FILE_PATHS_EVENT } from "@/components/path-input";
import { offerHomeLibraryPaths } from "@/components/library-events"; // [recall]

export async function uploadAttachmentFiles(files: File[]): Promise<string[]> {
	const body = new FormData();
	for (const file of files) body.append("files", file);
	const response = await fetch("/api/attachments", { method: "POST", body });
	const result = await response.json();
	if (!response.ok) throw new Error(result.error);
	return result.paths;
}

function isDroppedDirectory(item: DataTransferItem | undefined): boolean {
	try {
		return item?.webkitGetAsEntry?.()?.isDirectory === true;
	} catch {
		// Without metadata the entry remains unmarked, as in a native path drop.
		return false;
	}
}

/** The content area only: the sidebar is deliberately outside this zone. */
export function FilePathDropZone({ children, className, onContentRoot }: {
	children: React.ReactNode;
	className?: string;
	onContentRoot?: (element: HTMLElement | null) => void;
}) {
	const t = useT();
	const root = useRef<HTMLElement>(null);
	useEffect(() => {
		onContentRoot?.(root.current);
		return () => { onContentRoot?.(null); };
	}, [onContentRoot]);
	const depth = useRef(0);
	const [dragging, setDragging] = useState(false);
	const [notice, setNotice] = useState("");
	const hasFiles = (event: React.DragEvent) => Array.from(event.dataTransfer.types).includes("Files");
	const clearDrag = () => { depth.current = 0; setDragging(false); };
	useEffect(() => {
		// The sidebar remains a non-target, but dropping a file there must not
		// navigate the app away. No indicator or attachment is produced there.
		const preventOutsideNavigation = (event: DragEvent) => {
			if (Array.from(event.dataTransfer?.types ?? []).includes("Files")
				&& event.target instanceof Node && !root.current?.contains(event.target)) event.preventDefault();
		};
		window.addEventListener("dragover", preventOutsideNavigation);
		window.addEventListener("drop", preventOutsideNavigation);
		return () => {
			window.removeEventListener("dragover", preventOutsideNavigation);
			window.removeEventListener("drop", preventOutsideNavigation);
		};
	}, []);
	const dropFiles = async (event: React.DragEvent<HTMLElement>) => {
		if (!hasFiles(event)) return;
		event.preventDefault();
		event.stopPropagation();
		clearDrag();
		const zone = event.currentTarget;
		const active = document.activeElement?.closest<HTMLElement>("[data-file-path-input]");
		const focused = active && zone.contains(active) ? active : null;
		const entries = Array.from(event.dataTransfer.items).filter((item) => item.kind === "file");
		const files = Array.from(event.dataTransfer.files);
		const bridge = window.lh;
		const messages: string[] = [];
		const paths: string[] = [];
		if (bridge) {
			for (const [index, file] of files.entries()) {
				try {
					const original = bridge.getPathForFile?.(file);
					if (!original) throw new Error(t("graph.no.local.file.path.returned"));
					const path = isDroppedDirectory(entries[index]) ? directoryReferencePath(original) : original;
					quoteFilePath(path);
					paths.push(path);
				} catch (error) {
					messages.push(`${file.name}: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
		} else {
			// Read entry types and files synchronously while the drop data is available.
			const uploadable: File[] = [];
			if (entries.length) {
				let hasDirectory = false;
				for (const item of entries) {
					if (isDroppedDirectory(item)) {
						hasDirectory = true;
					} else {
						const file = item.getAsFile();
						if (file) uploadable.push(file);
					}
				}
				if (hasDirectory) messages.push(t("graph.drop.folders.desktop.only"));
			} else {
				uploadable.push(...files);
			}
			if (uploadable.length) {
				try {
					paths.push(...await uploadAttachmentFiles(uploadable));
					paths.forEach(quoteFilePath);
				} catch (error) {
					setNotice([...messages, error instanceof Error ? error.message : String(error)].join("\n"));
					return;
				}
			}
		}
		if (paths.length && !offerHomeLibraryPaths(paths)) {
			if (focused && zone.contains(focused)) {
				focused.dispatchEvent(new CustomEvent(INSERT_FILE_PATHS_EVENT, { detail: paths }));
			} else if (focused || !appendToPrimaryInput(paths.map(quoteFilePath).join(" "))) {
				messages.push(t("graph.open.a.chat.to.attach.file.paths"));
			}
		}
		setNotice(messages.join("\n"));
	};
	return (
		<main
			ref={root}
			className={className}
			data-testid="file-path-drop-zone"
			onDragEnter={(event) => {
				if (!hasFiles(event)) return;
				event.preventDefault();
				depth.current++;
				setDragging(true);
				setNotice("");
			}}
			onDragOver={(event) => {
				if (!hasFiles(event)) return;
				event.preventDefault();
				event.dataTransfer.dropEffect = "copy";
			}}
			onDragLeave={(event) => {
				if (!hasFiles(event)) return;
				depth.current = Math.max(0, depth.current - 1);
				if (depth.current === 0) setDragging(false);
			}}
			onDragEnd={clearDrag}
			onDrop={dropFiles}
		>
			{children}
			{dragging && (
				<div data-testid="file-path-drop-indicator" className="pointer-events-none absolute inset-2 z-50 flex items-center justify-center rounded-xl border-2 border-dashed border-primary bg-background/85 p-6 text-center backdrop-blur-sm">
					<div className="flex max-w-md flex-col items-center gap-3">
						<FileSymlinkIcon className="size-8 text-primary" aria-hidden />
						{/* [recall] Home drops choose a library action instead of attaching to the composer. */}
						<span className="font-ui text-sm">{root.current?.querySelector("[data-library-home]")
							? t("recall.library.dropHint")
							: t(window.lh ? "graph.drop.to.attach.file.paths" : "graph.drop.to.upload.files")}</span>
					</div>
				</div>
			)}
			{notice && <div role="status" className="absolute bottom-2 left-1/2 z-50 flex max-w-[90%] -translate-x-1/2 items-center gap-2 rounded-md border bg-card px-3 py-2 font-ui text-xs shadow-sm">
				<span className="whitespace-pre-wrap break-words">{notice}</span>
				<button type="button" aria-label={t("graph.dismiss.attachment.notice")} onClick={() => setNotice("")} className="shrink-0 rounded-sm p-1 hover:bg-accent"><XIcon className="size-3" aria-hidden /></button>
			</div>}
		</main>
	);
}
