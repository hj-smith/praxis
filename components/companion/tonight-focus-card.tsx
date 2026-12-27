"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import {
	BellIcon,
	CheckCircle2Icon,
	ClockIcon,
	CopyIcon,
	MoonIcon,
	PencilIcon,
	RotateCcwIcon,
	SendIcon,
	SmartphoneIcon,
	Trash2Icon,
	XIcon,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { TonightReview, statusLabel } from "./tonight-review";
import { reminderAllowed } from "@/src/core/tonight-focus";
import type { TonightFocusPayload, TonightLogStatus, TonightNote } from "@/src/core/tonight-focus";

const POLL_INTERVAL_MS = 30_000;
const SHORTCUT_SCHEME_TEMPLATE = "praxis://capture?text=";

let inlineTonightHostCount = 0;
let sharedTonightPayload: TonightFocusPayload | null = null;
let sharedReminderVisible = false;
let sharedSnoozeTimer: ReturnType<typeof setTimeout> | null = null;
const hostListeners = new Set<() => void>();
const stateListeners = new Set<() => void>();

function notifyHosts() {
	for (const fn of hostListeners) fn();
}

function notifyState() {
	for (const fn of stateListeners) fn();
}

function subscribeHosts(fn: () => void) {
	hostListeners.add(fn);
	return () => { hostListeners.delete(fn); };
}

function hasInlineHost() {
	return inlineTonightHostCount > 0;
}

function useRegisterInlineTonightHost() {
	useEffect(() => {
		inlineTonightHostCount += 1;
		notifyHosts();
		return () => {
			inlineTonightHostCount = Math.max(0, inlineTonightHostCount - 1);
			notifyHosts();
		};
	}, []);
}

function subscribeSharedState(fn: () => void) {
	stateListeners.add(fn);
	return () => { stateListeners.delete(fn); };
}

function getSharedPayload() {
	return sharedTonightPayload;
}

function getSharedReminderVisible() {
	return sharedReminderVisible;
}

function setSharedPayload(next: TonightFocusPayload) {
	const changedDay = sharedTonightPayload?.today !== next.today;
	sharedTonightPayload = next;
	if (changedDay || next.todayStatus !== null || !reminderAllowed(next.focus)) {
		sharedReminderVisible = false;
		if (sharedSnoozeTimer) {
			clearTimeout(sharedSnoozeTimer);
			sharedSnoozeTimer = null;
		}
	}
	notifyState();
}

async function fetchTonight(includeTrashed = false): Promise<TonightFocusPayload> {
	const url = includeTrashed ? "/api/tonight?include_trashed=1" : "/api/tonight";
	const res = await fetch(url, { cache: "no-store" });
	const data = (await res.json()) as TonightFocusPayload & { error?: string };
	if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
	return data;
}

async function postTonight(body: Record<string, unknown>): Promise<TonightFocusPayload & { note?: TonightNote; claimed?: boolean }> {
	const res = await fetch("/api/tonight", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const data = (await res.json()) as TonightFocusPayload & { error?: string; note?: TonightNote };
	if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
	return data;
}

function fireBedtimeDesktopNotification(payload: TonightFocusPayload, zh: boolean) {
	if (typeof window === "undefined" || typeof Notification === "undefined") return;
	if (Notification.permission !== "granted") return;
	try {
		const n = new Notification(
			zh ? "Praxis · 睡前提醒" : "Praxis · Bedtime reminder",
			{
				body: zh ? "打开「今天」看看今晚的安排。" : "Open Today to see tonight’s plan.",
				tag: `praxis-tonight-${payload.today}`,
			},
		);
		n.onclick = () => {
			window.focus();
			window.location.href = "/today#tonight";
		};
	} catch {
		/* Ignore in restricted webviews */
	}
}

function useTonightSync(options: { includeTrashed?: boolean; enabled?: boolean } = {}) {
	const enabled = options.enabled ?? true;
	const includeTrashed = options.includeTrashed ?? false;
	const { locale } = useI18n();
	const zh = locale === "zh-CN";
	const payload = useSyncExternalStore(subscribeSharedState, getSharedPayload, () => null);
	const reminderVisible = useSyncExternalStore(subscribeSharedState, getSharedReminderVisible, () => false);
	const [error, setError] = useState("");
	const ackingRef = useRef(false);

	const refresh = useCallback(async () => {
		if (!enabled) return;
		try {
			const next = await fetchTonight(includeTrashed);
			setSharedPayload(next);
			setError("");
			if (next.reminderDue && !ackingRef.current) {
				ackingRef.current = true;
				try {
					const acked = await postTonight({ action: "ack_reminder", date: next.today, include_trashed: includeTrashed });
					setSharedPayload(acked);
					if (acked.claimed) {
						sharedReminderVisible = true;
						notifyState();
						fireBedtimeDesktopNotification(acked, zh);
					}
				} finally {
					ackingRef.current = false;
				}
			}
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		}
	}, [enabled, includeTrashed, zh]);

	useEffect(() => {
		if (!enabled) return;
		void refresh();
		const timer = setInterval(() => void refresh(), POLL_INTERVAL_MS);
		const onVisible = () => {
			if (document.visibilityState === "visible") void refresh();
		};
		document.addEventListener("visibilitychange", onVisible);
		return () => {
			clearInterval(timer);
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, [enabled, refresh]);

	const dismissReminder = useCallback(() => {
		if (sharedSnoozeTimer) {
			clearTimeout(sharedSnoozeTimer);
			sharedSnoozeTimer = null;
		}
		sharedReminderVisible = false;
		notifyState();
	}, []);

	const snoozeReminder = useCallback((minutes = 15) => {
		sharedReminderVisible = false;
		notifyState();
		if (sharedSnoozeTimer) clearTimeout(sharedSnoozeTimer);
		sharedSnoozeTimer = setTimeout(() => {
			sharedSnoozeTimer = null;
			if (sharedTonightPayload && sharedTonightPayload.todayStatus === null) {
				sharedReminderVisible = true;
				notifyState();
				fireBedtimeDesktopNotification(sharedTonightPayload, zh);
			}
		}, minutes * 60_000);
	}, [zh]);

	return { payload, reminderVisible, error, setError, refresh, dismissReminder, snoozeReminder };
}

function formatNoteTime(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "";
	return d.toLocaleTimeString("zh-CN", {
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
		timeZone: "Asia/Shanghai",
	});
}

export function TonightFocusCard({ compact = false }: { compact?: boolean }) {
	useRegisterInlineTonightHost();
	const { locale } = useI18n();
	const zh = locale === "zh-CN";
	const [showTrash, setShowTrash] = useState(false);
	const { payload, error, setError, refresh } = useTonightSync({ includeTrashed: !compact && showTrash });
	const [busy, setBusy] = useState(false);
	const [editingFocus, setEditingFocus] = useState(false);
	const [draftTitle, setDraftTitle] = useState("");
	const [draftOrdinary, setDraftOrdinary] = useState("");
	const [draftFallback, setDraftFallback] = useState("");
	const [draftTime, setDraftTime] = useState("22:30");
	const [draftReminderOn, setDraftReminderOn] = useState(true);

	const [noteText, setNoteText] = useState("");
	const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
	const [editingNoteText, setEditingNoteText] = useState("");
	const [shortcutOpen, setShortcutOpen] = useState(false);
	const [copied, setCopied] = useState(false);
	const [highlighted, setHighlighted] = useState(false);

	useEffect(() => {
		if (typeof window === "undefined") return;
		const params = new URLSearchParams(window.location.search);
		const captured = params.get("capture")?.trim();
		const capturedUrl = params.get("url")?.trim() || undefined;
		if (captured || capturedUrl) {
			void postTonight({
				action: "capture",
				text: captured ?? "",
				...(capturedUrl ? { url: capturedUrl } : {}),
				source: "shortcut",
				include_trashed: !compact && showTrash,
			}).then((next) => {
				setSharedPayload(next);
				const cleanUrl = new URL(window.location.href);
				cleanUrl.searchParams.delete("capture");
				cleanUrl.searchParams.delete("url");
				window.history.replaceState({}, "", cleanUrl.toString());
			}).catch(() => {});
		}
		if (window.location.hash === "#tonight" || params.get("focus") === "tonight") {
			setHighlighted(true);
			const timer = setTimeout(() => setHighlighted(false), 2600);
			return () => clearTimeout(timer);
		}
	}, [compact, showTrash]);

	const openEditor = () => {
		if (!payload) return;
		setDraftTitle(payload.focus.title);
		setDraftOrdinary(payload.focus.ordinaryAction);
		setDraftFallback(payload.focus.fallbackAction);
		setDraftTime(payload.focus.reminderTime);
		setDraftReminderOn(payload.focus.reminderEnabled);
		setEditingFocus(true);
	};

	const saveFocus = async (e: React.FormEvent) => {
		e.preventDefault();
		setBusy(true);
		setError("");
		try {
			const next = await postTonight({
				action: "update_focus",
				title: draftTitle,
				ordinaryAction: draftOrdinary,
				fallbackAction: draftFallback,
				reminderTime: draftTime,
				reminderEnabled: draftReminderOn,
				include_trashed: !compact && showTrash,
			});
			setSharedPayload(next);
			setEditingFocus(false);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	const tapStatus = async (status: TonightLogStatus) => {
		if (!payload || busy) return;
		setBusy(true);
		setError("");
		try {
			const nextStatus = payload.todayStatus === status ? null : status;
			const next = await postTonight({
				action: "log",
				status: nextStatus,
				date: payload.today,
				include_trashed: !compact && showTrash,
			});
			setSharedPayload(next);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	const submitNote = async (e: React.FormEvent) => {
		e.preventDefault();
		const trimmed = noteText.trim();
		if (!trimmed || busy) return;
		setBusy(true);
		setError("");
		try {
			const next = await postTonight({
				action: "capture",
				text: trimmed,
				source: "web",
				include_trashed: !compact && showTrash,
			});
			setSharedPayload(next);
			setNoteText("");
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	const saveNoteEdit = async (id: string) => {
		const trimmed = editingNoteText.trim();
		if (!trimmed || busy) return;
		setBusy(true);
		setError("");
		try {
			const next = await postTonight({
				action: "edit_note",
				id,
				text: trimmed,
				include_trashed: !compact && showTrash,
			});
			setSharedPayload(next);
			setEditingNoteId(null);
			setEditingNoteText("");
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	const trashOrRestore = async (id: string, restore: boolean) => {
		if (busy) return;
		setBusy(true);
		setError("");
		try {
			const next = await postTonight({
				action: restore ? "restore_note" : "trash_note",
				id,
				include_trashed: !compact && showTrash,
			});
			setSharedPayload(next);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	const copyShortcutUrl = async () => {
		try {
			await navigator.clipboard.writeText(SHORTCUT_SCHEME_TEMPLATE);
			setCopied(true);
			setTimeout(() => setCopied(false), 1800);
		} catch {
			/* ignore */
		}
	};

	if (!payload) {
		return (
			<section
				id="tonight"
				data-testid="tonight-focus-card"
				className={compact ? "mt-3 rounded-lg border border-border bg-background p-3" : "my-4 rounded-xl border border-border bg-card p-4"}
			>
				<div className="flex items-center gap-2 text-sm text-muted-foreground">
					<MoonIcon className="size-4 text-primary" />
					<span>{zh ? "正在读取今晚主卡…" : "Loading tonight's card…"}</span>
				</div>
			</section>
		);
	}

	const active = !payload.focus.mode || payload.focus.mode === "active";
	const activeNotes = payload.notes.filter((n) => !n.trashedAt);
	const trashedNotes = payload.notes.filter((n) => Boolean(n.trashedAt));
	const visibleNotes = compact ? activeNotes.slice(0, 3) : activeNotes;

	return (
		<section
			id="tonight"
			data-testid="tonight-focus-card"
			className={[
				compact ? "mt-3 rounded-lg border bg-background p-3" : "my-4 rounded-xl border bg-card p-5 shadow-xs",
				highlighted ? "border-primary ring-2 ring-primary/30" : "border-border",
			].join(" ")}
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex items-center gap-2">
					<MoonIcon className="size-4 shrink-0 text-primary" />
					<h2 className={compact ? "text-sm font-semibold" : "text-base font-semibold"}>
						{zh
							? (payload.focus.title.startsWith("今晚") ? payload.focus.title : `今晚 · ${payload.focus.title}`)
							: `Tonight · ${payload.focus.title}`}
					</h2>
					{reminderAllowed(payload.focus) && (
						<span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary tabular-nums">
							<BellIcon className="size-3" />
							{payload.focus.reminderTime}
						</span>
					)}
				</div>
				<div className="flex items-center gap-1.5">
					{compact && (
						<Link href="/today#tonight" className="text-xs text-primary hover:underline">
							{zh ? "详情" : "Details"}
						</Link>
					)}
					<button
						type="button"
						onClick={openEditor}
						data-testid="tonight-edit-btn"
						className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
					>
						<PencilIcon className="size-3" />
						<span>{zh ? "改做法" : "Edit"}</span>
					</button>
				</div>
			</div>

			{error && (
				<p role="alert" className="mt-2 text-xs text-destructive">{error}</p>
			)}

			{editingFocus ? (
				<form onSubmit={saveFocus} className="mt-3 space-y-2.5 rounded-lg border border-border bg-muted/30 p-3 text-xs">
					<label className="block space-y-1">
						<span className="font-medium text-foreground">{zh ? "今晚焦点" : "Tonight's focus"}</span>
						<input
							value={draftTitle}
							onChange={(e) => setDraftTitle(e.target.value)}
							required
							className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
						/>
					</label>
					<label className="block space-y-1">
						<span className="font-medium text-foreground">{zh ? "寻常做法" : "Ordinary action"}</span>
						<textarea
							value={draftOrdinary}
							onChange={(e) => setDraftOrdinary(e.target.value)}
							required
							rows={2}
							className="w-full resize-y rounded-md border border-border bg-background px-2.5 py-1.5 text-sm leading-relaxed"
						/>
					</label>
					<label className="block space-y-1">
						<span className="font-medium text-foreground">{zh ? "60 秒保底做法" : "60-second fallback"}</span>
						<textarea
							value={draftFallback}
							onChange={(e) => setDraftFallback(e.target.value)}
							required
							rows={2}
							className="w-full resize-y rounded-md border border-border bg-background px-2.5 py-1.5 text-sm leading-relaxed"
						/>
					</label>
					<div className="flex flex-wrap items-center gap-3">
						<label className="inline-flex items-center gap-1.5">
							<input
								type="checkbox"
								checked={draftReminderOn}
								onChange={(e) => setDraftReminderOn(e.target.checked)}
							/>
							<span>{zh ? "睡前提醒" : "Bedtime reminder"}</span>
						</label>
						<input
							type="time"
							value={draftTime}
							onChange={(e) => setDraftTime(e.target.value)}
							disabled={!draftReminderOn}
							className="rounded-md border border-border bg-background px-2 py-1 tabular-nums"
						/>
					</div>
					<div className="flex items-center gap-2 pt-1">
						<button type="submit" disabled={busy} className="rounded-md bg-primary px-3 py-1.5 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50">
							{zh ? "保存" : "Save"}
						</button>
						<button type="button" onClick={() => setEditingFocus(false)} className="rounded-md border border-border px-3 py-1.5 text-muted-foreground hover:bg-accent">
							{zh ? "取消" : "Cancel"}
						</button>
					</div>
				</form>
			) : active && (
				<>
					<p className="mt-1.5 text-xs text-muted-foreground" data-testid="tonight-status-text">
						{payload.todayStatus === "ordinary"
							? (zh ? "今晚已记下：完成了寻常做法（再点一下可撤销）" : "Logged: ordinary action done (tap again to undo)")
							: payload.todayStatus === "fallback"
								? (zh ? "今晚已记下：完成了 60 秒保底（再点一下可撤销）" : "Logged: 60s fallback done (tap again to undo)")
								: payload.todayStatus ? (zh ? "今晚已记下 · " : "Logged · ") + statusLabel(payload.todayStatus, zh)
								: (zh ? "点一下算做了，没点算未知，不算失败。" : "Tap once when done; unlogged means unknown, never failure.")}
					</p>

					<div className={compact ? "mt-2.5 space-y-2" : "mt-3 grid gap-2.5 sm:grid-cols-2"}>
						<button
							type="button"
							disabled={busy}
							data-testid="tonight-ordinary-btn"
							aria-pressed={payload.todayStatus === "ordinary"}
							onClick={() => void tapStatus("ordinary")}
							className={[
								"flex w-full items-start gap-2.5 rounded-lg border p-3 text-left transition-colors",
								payload.todayStatus === "ordinary"
									? "border-emerald-600/50 bg-emerald-500/10 text-foreground"
									: "border-border bg-background hover:border-primary/50 hover:bg-accent/40",
							].join(" ")}
						>
							<CheckCircle2Icon className={payload.todayStatus === "ordinary" ? "mt-0.5 size-4 shrink-0 text-emerald-600" : "mt-0.5 size-4 shrink-0 text-muted-foreground"} />
							<span className="min-w-0 flex-1 space-y-0.5">
								<span className="block text-xs font-semibold text-foreground">
									{zh ? "寻常做法" : "Ordinary action"}
									{payload.todayStatus === "ordinary" && (
										<span className="ml-1.5 font-normal text-emerald-700 dark:text-emerald-400">
											{zh ? "· 已做" : "· Done"}
										</span>
									)}
								</span>
								<span className="block text-xs leading-relaxed text-muted-foreground">{payload.focus.ordinaryAction}</span>
							</span>
						</button>

						<button
							type="button"
							disabled={busy}
							data-testid="tonight-fallback-btn"
							aria-pressed={payload.todayStatus === "fallback"}
							onClick={() => void tapStatus("fallback")}
							className={[
								"flex w-full items-start gap-2.5 rounded-lg border p-3 text-left transition-colors",
								payload.todayStatus === "fallback"
									? "border-amber-600/50 bg-amber-500/10 text-foreground"
									: "border-border bg-background hover:border-primary/50 hover:bg-accent/40",
							].join(" ")}
						>
							<CheckCircle2Icon className={payload.todayStatus === "fallback" ? "mt-0.5 size-4 shrink-0 text-amber-600" : "mt-0.5 size-4 shrink-0 text-muted-foreground"} />
							<span className="min-w-0 flex-1 space-y-0.5">
								<span className="block text-xs font-semibold text-foreground">
									{zh ? "60 秒保底" : "60-second fallback"}
									{payload.todayStatus === "fallback" && (
										<span className="ml-1.5 font-normal text-amber-700 dark:text-amber-400">
											{zh ? "· 已保底" : "· Done"}
										</span>
									)}
								</span>
								<span className="block text-xs leading-relaxed text-muted-foreground">{payload.focus.fallbackAction}</span>
							</span>
						</button>
					</div>
				</>
			)}

			{!editingFocus && <TonightReview payload={payload} zh={zh} busy={busy} save={async change => {
				if (busy) return false;
				setBusy(true);
				setError("");
				try {
					setSharedPayload(await postTonight({ ...change, include_trashed: !compact && showTrash }));
					return true;
				} catch (cause) {
					setError(cause instanceof Error ? cause.message : String(cause));
					return false;
				} finally {
					setBusy(false);
				}
			}} />}

			{/* 随手记一句 + iPhone 快捷指令分享菜单接入 */}
			<div className="mt-3 border-t border-border/70 pt-3">
				<form onSubmit={submitNote} className="flex items-end gap-2">
					<textarea
						value={noteText}
						onChange={(e) => setNoteText(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
								e.preventDefault();
								void submitNote(e as unknown as React.FormEvent);
							}
						}}
						rows={2}
						data-testid="tonight-note-input"
						placeholder={zh ? "随手记一句…" : "Jot one line…"}
						className="min-w-0 flex-1 resize-y rounded-md border border-border bg-background px-2.5 py-1.5 text-xs leading-relaxed placeholder:text-muted-foreground focus:border-primary focus:outline-none"
					/>
					<button
						type="submit"
						disabled={busy || !noteText.trim()}
						data-testid="tonight-note-submit"
						className="inline-flex shrink-0 items-center gap-1 rounded-md bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-40"
					>
						<SendIcon className="size-3" />
						<span>{zh ? "记下" : "Save"}</span>
					</button>
				</form>

				{visibleNotes.length > 0 && (
					<ul className="mt-2.5 space-y-1.5" data-testid="tonight-notes-list">
						{visibleNotes.map((note) => (
							<li key={note.id} className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5 text-xs">
								{editingNoteId === note.id ? (
									<div className="flex items-end gap-1.5">
										<textarea
											value={editingNoteText}
											onChange={(e) => setEditingNoteText(e.target.value)}
											rows={2}
											className="min-w-0 flex-1 resize-y rounded border border-border bg-background px-2 py-1 text-xs leading-relaxed"
											autoFocus
										/>
										<button type="button" onClick={() => void saveNoteEdit(note.id)} className="rounded bg-primary px-2 py-1 text-primary-foreground">
											{zh ? "存" : "Save"}
										</button>
										<button type="button" onClick={() => setEditingNoteId(null)} className="rounded border border-border px-2 py-1 text-muted-foreground">
											{zh ? "撤" : "Cancel"}
										</button>
									</div>
								) : (
									<div className="flex items-start justify-between gap-2">
										<div className="min-w-0 flex-1">
											<p className="break-words text-foreground">{note.text}</p>
											{note.url && (
												<a href={note.url} target="_blank" rel="noreferrer" className="block truncate text-[11px] text-primary hover:underline">
													{note.url}
												</a>
											)}
											<span className="text-[11px] text-muted-foreground tabular-nums">
												{formatNoteTime(note.createdAt)}
												{note.source === "shortcut" ? (zh ? " · 快捷指令" : " · Shortcut") : ""}
											</span>
										</div>
										{!compact && (
											<div className="flex shrink-0 items-center gap-1">
												<button
													type="button"
													aria-label={zh ? "编辑" : "Edit"}
													onClick={() => { setEditingNoteId(note.id); setEditingNoteText(note.text); }}
													className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
												>
													<PencilIcon className="size-3" />
												</button>
												<button
													type="button"
													aria-label={zh ? "移到回收站" : "Trash"}
													onClick={() => void trashOrRestore(note.id, false)}
													className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-destructive"
												>
													<Trash2Icon className="size-3" />
												</button>
											</div>
										)}
									</div>
								)}
							</li>
						))}
					</ul>
				)}

				{!compact && (
					<div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
						<button
							type="button"
							onClick={() => setShortcutOpen((v) => !v)}
							data-testid="tonight-shortcut-toggle"
							className="inline-flex items-center gap-1 text-primary hover:underline"
						>
							<SmartphoneIcon className="size-3.5" />
							<span>{zh ? "iPhone 分享菜单（快捷指令）接入" : "iPhone Share Sheet Shortcut"}</span>
						</button>
						{payload.trashedCount > 0 && (
							<button
								type="button"
								onClick={() => {
									const next = !showTrash;
									setShowTrash(next);
									void fetchTonight(next).then(setSharedPayload).catch(() => {});
								}}
								className="hover:text-foreground hover:underline"
							>
								{showTrash
									? (zh ? "收起回收站" : "Hide trash")
									: (zh ? `回收站 (${payload.trashedCount})` : `Trash (${payload.trashedCount})`)}
							</button>
						)}
					</div>
				)}

				{!compact && shortcutOpen && (
					<div className="mt-2 space-y-1.5 rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground" data-testid="tonight-shortcut-guide">
						<p className="font-medium text-foreground">
							{zh ? "3 步把 Praxis 接进 iPhone 任意 App 的「分享」菜单：" : "3 steps to capture from iPhone Share Sheet:"}
						</p>
						<ol className="list-decimal space-y-1 pl-4">
							<li>{zh ? "打开 iPhone「快捷指令」→ 新建 → 勾选「在共享表单中显示」（接收文本与 URL）。" : "Open Apple Shortcuts → New → enable 'Show in Share Sheet' (Text & URLs)."}</li>
							<li>{zh ? "添加操作「URL 编码」（编码「快捷指令输入」）。" : "Add 'URL Encode' on Shortcut Input."}</li>
							<li>{zh ? "添加操作「打开 URL」，填入下方模板并拼接上一步结果：" : "Add 'Open URLs' with this prefix + encoded output:"}</li>
						</ol>
						<div className="flex items-center gap-2 pt-1">
							<code className="min-w-0 flex-1 truncate rounded border border-border bg-background px-2 py-1 font-mono text-[11px] text-foreground">
								{SHORTCUT_SCHEME_TEMPLATE}
							</code>
							<button
								type="button"
								onClick={() => void copyShortcutUrl()}
								className="inline-flex shrink-0 items-center gap-1 rounded border border-border bg-background px-2 py-1 text-xs text-foreground hover:bg-accent"
							>
								<CopyIcon className="size-3" />
								<span>{copied ? (zh ? "已复制" : "Copied") : (zh ? "复制" : "Copy")}</span>
							</button>
						</div>
					</div>
				)}

				{!compact && showTrash && trashedNotes.length > 0 && (
					<ul className="mt-2 space-y-1 border-t border-border/60 pt-2 text-xs text-muted-foreground">
						{trashedNotes.map((note) => (
							<li key={note.id} className="flex items-center justify-between gap-2 rounded bg-muted/20 px-2 py-1">
								<span className="min-w-0 flex-1 truncate line-through">{note.text}</span>
								<button
									type="button"
									onClick={() => void trashOrRestore(note.id, true)}
									className="inline-flex shrink-0 items-center gap-1 text-primary hover:underline"
								>
									<RotateCcwIcon className="size-3" />
									<span>{zh ? "恢复" : "Restore"}</span>
								</button>
							</li>
						))}
					</ul>
				)}
			</div>
		</section>
	);
}

/** Global bedtime reminder mounted in RootLayout so it gently appears on any page
 *  (lesson, reader, review, 3D graph, collapsed Home) when no TonightFocusCard is visible. */
export function TonightBedtimeGlobalReminder() {
	const handledInline = useSyncExternalStore(subscribeHosts, hasInlineHost, () => false);
	const { locale } = useI18n();
	const zh = locale === "zh-CN";
	const { payload, reminderVisible, dismissReminder, snoozeReminder } = useTonightSync({
		includeTrashed: false,
		enabled: !handledInline,
	});
	const [busy, setBusy] = useState(false);

	if (handledInline || !reminderVisible || !payload || payload.todayStatus !== null) return null;

	const quickLog = async (status: TonightLogStatus) => {
		setBusy(true);
		try {
			const next = await postTonight({ action: "log", status, date: payload.today });
			setSharedPayload(next);
			dismissReminder();
		} catch {
			/* ignore */
		} finally {
			setBusy(false);
		}
	};

	return (
		<aside
			role="status"
			aria-live="polite"
			data-testid="tonight-global-reminder"
			className="fixed bottom-4 right-4 z-50 w-[min(23rem,calc(100vw-2rem))] space-y-2.5 rounded-xl border border-primary/40 bg-popover/95 p-3.5 text-popover-foreground shadow-lg backdrop-blur"
		>
			<div className="flex items-center justify-between gap-2 text-xs font-semibold text-primary">
				<span className="inline-flex items-center gap-1.5">
					<MoonIcon className="size-3.5" />
					<span>{zh ? `睡前提醒 · ${payload.focus.title}` : `Bedtime · ${payload.focus.title}`}</span>
					<span className="tabular-nums font-normal text-muted-foreground">{payload.focus.reminderTime}</span>
				</span>
				<button
					type="button"
					aria-label={zh ? "关闭提醒" : "Dismiss"}
					onClick={dismissReminder}
					className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
				>
					<XIcon className="size-3.5" />
				</button>
			</div>
			<p className="text-xs leading-relaxed text-foreground">{payload.focus.ordinaryAction}</p>
			<p className="text-[11px] leading-relaxed text-muted-foreground">
				{zh ? `60 秒保底：${payload.focus.fallbackAction}` : `60s fallback: ${payload.focus.fallbackAction}`}
			</p>
			<div className="flex flex-wrap items-center gap-1.5">
				<button
					type="button"
					disabled={busy}
					onClick={() => void quickLog("ordinary")}
					className="rounded bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
				>
					{zh ? "寻常做了" : "Done"}
				</button>
				<button
					type="button"
					disabled={busy}
					onClick={() => void quickLog("fallback")}
					className="rounded border border-border px-2.5 py-1 text-xs text-foreground hover:bg-accent disabled:opacity-50"
				>
					{zh ? "60 秒保底" : "60s fallback"}
				</button>
				<Link
					href="/today#tonight"
					onClick={dismissReminder}
					className="rounded border border-border px-2 py-1 text-xs text-primary hover:bg-accent"
				>
					{zh ? "打开主卡" : "Open card"}
				</Link>
				<button
					type="button"
					onClick={() => snoozeReminder(15)}
					className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
				>
					<ClockIcon className="size-3" />
					<span>{zh ? "15 分钟后再提" : "15m later"}</span>
				</button>
			</div>
		</aside>
	);
}
