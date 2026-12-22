"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { EyeIcon, PencilIcon, Trash2Icon } from "lucide-react";
import { useT } from "@/lib/i18n";
import { HostMarkdown } from "@/components/host-markdown";
import { appendMarkdownToNotes } from "@/components/session-notes-actions";

export interface PendingNotesAppend {
	id: number;
	markdown: string;
}

type SaveStatus = "loading" | "idle" | "dirty" | "saving" | "saved" | "error";

const AUTOSAVE_DELAY_MS = 450;

const noteBackupKey = (chatId: string) => `lh:session-notes:unsaved:${chatId}`;

function readUnsavedNoteBackup(chatId: string): { content: string; reason: string } | null {
	try {
		const raw = window.localStorage.getItem(noteBackupKey(chatId));
		if (!raw) return null;
		const parsed = JSON.parse(raw) as { content?: unknown; reason?: unknown };
		if (typeof parsed.content !== "string") return null;
		return { content: parsed.content, reason: typeof parsed.reason === "string" ? parsed.reason : "" };
	} catch {
		return null;
	}
}

function writeUnsavedNoteBackup(chatId: string, content: string, reason: string) {
	try {
		window.localStorage.setItem(noteBackupKey(chatId), JSON.stringify({ content, reason }));
	} catch { /* localStorage unavailable or full */ }
}

function clearUnsavedNoteBackup(chatId: string) {
	try {
		window.localStorage.removeItem(noteBackupKey(chatId));
	} catch { /* ignore */ }
}

async function readNotesError(res: Response): Promise<string> {
	const text = await res.text().catch(() => "");
	try {
		const data = JSON.parse(text) as { error?: string };
		if (data?.error) return data.error;
	} catch { /* plain text response */ }
	return text.trim() || `HTTP ${res.status}`;
}

export function SessionNotesPanel({
	chatId,
	pendingAppend,
	onAppendConsumed,
	autoFocusToken = 0,
}: {
	chatId: string;
	pendingAppend?: PendingNotesAppend | null;
	onAppendConsumed?: (id: number) => void;
	autoFocusToken?: number;
}) {
	const t = useT();
	const [content, setContent] = useState("");
	const [mode, setMode] = useState<"edit" | "preview">("edit");
	const [status, setStatus] = useState<SaveStatus>("loading");
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const [confirmClear, setConfirmClear] = useState(false);

	const textareaRef = useRef<HTMLTextAreaElement | null>(null);
	const loadedRef = useRef(false);
	const contentRef = useRef("");
	const savedContentRef = useRef("");
	const saveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const saveSeqRef = useRef(0);
	const queuedAppendsRef = useRef<PendingNotesAppend[]>([]);
	const consumedIdsRef = useRef<Set<number>>(new Set());

	contentRef.current = content;

	const persistNow = useCallback(async (nextContent: string) => {
		if (saveTimerRef.current) {
			clearTimeout(saveTimerRef.current);
			saveTimerRef.current = undefined;
		}
		if (nextContent === savedContentRef.current) {
			clearUnsavedNoteBackup(chatId);
			setStatus("saved");
			setErrorMessage(null);
			return;
		}
		const seq = ++saveSeqRef.current;
		setStatus("saving");
		setErrorMessage(null);
		try {
			const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/notes`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ content: nextContent }),
			});
			if (!res.ok) throw new Error(await readNotesError(res));
			savedContentRef.current = nextContent;
			clearUnsavedNoteBackup(chatId);
			if (seq === saveSeqRef.current) {
				setStatus("saved");
				setErrorMessage(null);
			}
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			writeUnsavedNoteBackup(chatId, nextContent, detail);
			if (seq === saveSeqRef.current) {
				setStatus("error");
				setErrorMessage(detail);
			}
		}
	}, [chatId]);

	const scheduleSave = useCallback((nextContent: string) => {
		if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
		setStatus("dirty");
		saveTimerRef.current = setTimeout(() => {
			saveTimerRef.current = undefined;
			void persistNow(nextContent);
		}, AUTOSAVE_DELAY_MS);
	}, [persistNow]);

	// Load per-session note on mount / chatId change
	useEffect(() => {
		let cancelled = false;
		loadedRef.current = false;
		setStatus("loading");
		setErrorMessage(null);
		setConfirmClear(false);

		const load = async () => {
			try {
				const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/notes`, { cache: "no-store" });
				if (!res.ok) throw new Error(await readNotesError(res));
				const data = await res.json() as { content?: string; exists?: boolean };
				if (cancelled) return;
				const serverContent = typeof data.content === "string" ? data.content : "";
				savedContentRef.current = serverContent;
				loadedRef.current = true;

				let initial = serverContent;
				let restoredReason: string | null = null;
				const backup = readUnsavedNoteBackup(chatId);
				if (backup) {
					if (backup.content === serverContent) {
						clearUnsavedNoteBackup(chatId);
					} else {
						initial = backup.content;
						restoredReason = backup.reason || "上次保存未完成，已恢复本地草稿";
					}
				}

				const queued = queuedAppendsRef.current.splice(0);
				if (queued.length > 0) {
					for (const item of queued) {
						initial = appendMarkdownToNotes(initial, item.markdown);
						onAppendConsumed?.(item.id);
					}
					contentRef.current = initial;
					setContent(initial);
					void persistNow(initial);
				} else if (restoredReason !== null) {
					contentRef.current = initial;
					setContent(initial);
					setStatus("error");
					setErrorMessage(restoredReason);
				} else {
					contentRef.current = initial;
					setContent(initial);
					setStatus(data.exists ? "saved" : "idle");
				}
			} catch (error) {
				if (cancelled) return;
				loadedRef.current = true;
				const backup = readUnsavedNoteBackup(chatId);
				if (backup) {
					contentRef.current = backup.content;
					setContent(backup.content);
				}
				setStatus("error");
				setErrorMessage(error instanceof Error ? error.message : String(error));
			}
		};
		void load();

		return () => {
			cancelled = true;
			if (saveTimerRef.current) {
				clearTimeout(saveTimerRef.current);
				saveTimerRef.current = undefined;
			}
			if (loadedRef.current && contentRef.current !== savedContentRef.current) {
				const pendingContent = contentRef.current;
				writeUnsavedNoteBackup(chatId, pendingContent, "");
				void fetch(`/api/chats/${encodeURIComponent(chatId)}/notes`, {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ content: pendingContent }),
					keepalive: true,
				}).then(async (res) => {
					if (res.ok) {
						clearUnsavedNoteBackup(chatId);
						return;
					}
					const detail = await readNotesError(res);
					writeUnsavedNoteBackup(chatId, pendingContent, detail);
				}, (error: unknown) => {
					writeUnsavedNoteBackup(chatId, pendingContent, error instanceof Error ? error.message : String(error));
				});
			}
		};
	}, [chatId, persistNow, onAppendConsumed]);

	// Handle selection-toolbar "Add to Notes" appends
	useEffect(() => {
		if (!pendingAppend || consumedIdsRef.current.has(pendingAppend.id)) return;
		consumedIdsRef.current.add(pendingAppend.id);
		if (!loadedRef.current) {
			queuedAppendsRef.current.push(pendingAppend);
			return;
		}
		const next = appendMarkdownToNotes(contentRef.current, pendingAppend.markdown);
		contentRef.current = next;
		setContent(next);
		setConfirmClear(false);
		onAppendConsumed?.(pendingAppend.id);
		void persistNow(next);
	}, [pendingAppend, persistNow, onAppendConsumed]);

	// Focus editor when explicitly triggered by shortcut or toolbar
	useEffect(() => {
		if (!autoFocusToken || mode !== "edit") return;
		textareaRef.current?.focus({ preventScroll: true });
	}, [autoFocusToken, mode]);

	const handleChange = (next: string) => {
		setContent(next);
		contentRef.current = next;
		setConfirmClear(false);
		scheduleSave(next);
	};

	const handleClear = () => {
		setConfirmClear(false);
		setContent("");
		contentRef.current = "";
		void persistNow("");
	};

	const charCount = content.replace(/\s/g, "").length;

	const statusText = (() => {
		switch (status) {
			case "loading":
				return t("main.notesLoading");
			case "dirty":
				return t("main.notesUnsaved");
			case "saving":
				return t("main.notesSaving");
			case "saved":
				return t("main.notesSaved");
			case "error":
				return t("main.notesSaveFailed", { reason: errorMessage ?? "" });
			case "idle":
				return t("main.notesLocalOnly");
		}
	})();

	return (
		<div data-testid="session-notes-panel" className="flex min-h-0 flex-1 flex-col bg-background">
			{/* Sub-toolbar: Edit / Preview + save status */}
			<div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
				<div role="group" aria-label={t("main.notesMode")} className="inline-flex rounded-md border border-border bg-muted/40 p-0.5 text-xs">
					<button
						type="button"
						data-testid="notes-mode-edit"
						aria-pressed={mode === "edit"}
						onClick={() => setMode("edit")}
						className={`inline-flex items-center gap-1 rounded px-2 py-1 font-medium transition-colors ${
							mode === "edit" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
						}`}
					>
						<PencilIcon className="size-3" aria-hidden="true" />
						{t("main.notesEdit")}
					</button>
					<button
						type="button"
						data-testid="notes-mode-preview"
						aria-pressed={mode === "preview"}
						onClick={() => setMode("preview")}
						className={`inline-flex items-center gap-1 rounded px-2 py-1 font-medium transition-colors ${
							mode === "preview" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
						}`}
					>
						<EyeIcon className="size-3" aria-hidden="true" />
						{t("main.notesPreview")}
					</button>
				</div>

				<div className="flex min-w-0 items-center gap-1.5 text-xs">
					<span
						data-testid="notes-save-status"
						className={`truncate ${status === "error" ? "text-destructive" : "text-muted-foreground"}`}
					>
						{statusText}
					</span>
					{status === "error" && (
						<button
							type="button"
							data-testid="notes-retry-save"
							onClick={() => void persistNow(contentRef.current)}
							className="shrink-0 rounded border border-border px-1.5 py-0.5 text-xs text-foreground hover:bg-accent"
						>
							{t("main.retry")}
						</button>
					)}
				</div>
			</div>

			{/* Main editor / preview area */}
			<div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
				{mode === "edit" ? (
					<textarea
						ref={textareaRef}
						data-testid="notes-editor"
						aria-label={t("main.sessionNotes")}
						value={content}
						disabled={status === "loading"}
						onChange={(e) => handleChange(e.target.value)}
						onBlur={() => {
							if (loadedRef.current && contentRef.current !== savedContentRef.current) {
								void persistNow(contentRef.current);
							}
						}}
						onKeyDown={(e) => {
							if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
								e.preventDefault();
								void persistNow(contentRef.current);
							}
						}}
						placeholder={t("main.notesPlaceholder")}
						className="min-h-0 w-full flex-1 resize-none bg-transparent p-4 font-mono text-sm leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/70"
					/>
				) : (
					<div data-testid="notes-preview" className="lh-prose min-h-0 flex-1 overflow-y-auto p-4">
						{content.trim() ? (
							<HostMarkdown text={content} />
						) : (
							<p className="text-sm text-muted-foreground">{t("main.notesEmptyPreview")}</p>
						)}
					</div>
				)}
			</div>

			{/* Footer: count + local-only notice + clear confirmation */}
			<div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/70 px-3 py-1.5 text-xs text-muted-foreground">
				<div className="flex min-w-0 items-center gap-2">
					<span data-testid="notes-count">{t("main.notesCharCount", { n: charCount })}</span>
					<span aria-hidden="true">·</span>
					<span className="truncate">{t("main.notesPrivacyHint")}</span>
				</div>
				<div className="flex shrink-0 items-center gap-1">
					{confirmClear ? (
						<>
							<button
								type="button"
								data-testid="notes-clear-confirm"
								onClick={handleClear}
								className="rounded border border-destructive/50 bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive hover:bg-destructive/20"
							>
								{t("main.notesClearConfirm")}
							</button>
							<button
								type="button"
								data-testid="notes-clear-cancel"
								onClick={() => setConfirmClear(false)}
								className="rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
							>
								{t("main.editPromptCancel")}
							</button>
						</>
					) : (
						<button
							type="button"
							data-testid="notes-clear"
							disabled={content.length === 0}
							onClick={() => setConfirmClear(true)}
							className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
						>
							<Trash2Icon className="size-3" aria-hidden="true" />
							{t("main.clear")}
						</button>
					)}
				</div>
			</div>
		</div>
	);
}
