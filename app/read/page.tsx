"use client";
/**
 * THE BILINGUAL READER (ZX-07, 2026-11-29): a library document page by page,
 * each paragraph with its translation under it (glossary terms fixed), and
 * the selection tools — translate, read aloud, save to the word notebook.
 * Translation runs in small batches so the first paragraphs show quickly;
 * the server caches every batch, so a reopened page is instant and free.
 */
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ChevronLeft, ChevronRight, FileText, FolderPlus, LoaderCircle, MessageSquarePlus } from "lucide-react";
import { useI18n, useT } from "@/lib/i18n";
import { TopBar } from "@/components/top-bar";
import { MessageResponse } from "@/components/ai-elements/message";
import { SelectionToolbar, type SelectionAction } from "@/components/selection-toolbar";
import { createWordActions, selectionContext, WordTools } from "@/components/language/word-tools";
import { NEW_SESSION_DRAFT_STORAGE_KEY } from "@/components/new-session";
import { readerParagraphs } from "@/components/language/reader-text";
import { LIBRARY_ADDED_EVENT, LIBRARY_CLOSED_EVENT } from "@/components/library-dialog";
import { LibraryHost } from "@/components/library-host";
import { openLibrary } from "@/components/library-events";
import type { LibraryRoot } from "@/src/core";
import { formatSourceDisplayTitle, sourceReaderHref, sourceStudyHref } from "@/src/core/source-study";

export default function ReadPage() {
	return <Suspense><ReadRoute /></Suspense>;
}

function ReadRoute() {
	const t = useT();
	const params = useSearchParams();
	const filePath = params.get("filePath");
	const sourceId = params.get("sourceId");
	const initialPage = Number(params.get("page")) || undefined;
	const highlight = params.has("highlight") ? Number(params.get("highlight")) : undefined;
	const node = params.get("node");
	const offset = Number(params.get("offset"));
	const length = Number(params.get("length"));
	return (
		<div className="flex h-dvh min-w-0 flex-col">
			<TopBar><span>{t("read.title")}</span></TopBar>
			{filePath || sourceId ? <Reader key={sourceId ? [sourceId, initialPage, highlight, offset, length, node].join(":") : filePath}
				filePath={filePath ?? ""} sourceId={sourceId} initialPage={initialPage} highlight={highlight} offset={offset} length={length} node={node} /> : <FilePicker />}
		</div>
	);
}

const baseName = (p: string) => p.split(/[\\/]/).at(-1) ?? p;
const FILES_PER_PAGE = 50;
type LibraryListing = { roots: LibraryRoot[] };

const FORMAT_LABELS: Readonly<Record<string, string>> = {
	pdf: "PDF",
	html: "HTML",
	htm: "HTML",
	md: "Markdown",
	markdown: "Markdown",
	txt: "TXT",
	docx: "DOCX",
	doc: "DOC",
	pptx: "PPTX",
	ppt: "PPT",
	xlsx: "XLSX",
	xls: "XLS",
	epub: "EPUB",
	rtf: "RTF",
	tex: "TeX",
	csv: "CSV",
};

function formatDateYmd(date: Date): string {
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

/** Human-readable metadata for a library file without exposing local drive letters or directory paths. */
function formatLibraryFileMeta(filePath: string, addedAt?: string | null, mtimeMs?: number): string {
	const name = baseName(filePath);
	const extMatch = /\.([A-Za-z0-9]{1,8})$/.exec(name);
	const extKey = extMatch?.[1]?.toLowerCase() ?? "";
	const formatLabel = extKey ? (FORMAT_LABELS[extKey] ?? extKey.toUpperCase()) : "";

	const folderDate = /(?:^|[\\/])((?:19|20)\d{2}-\d{2}-\d{2})(?:[\\/]|$)/.exec(filePath)?.[1];
	let dateLabel = folderDate ?? "";
	if (!dateLabel && addedAt) {
		const parsed = Date.parse(addedAt);
		if (Number.isFinite(parsed)) dateLabel = formatDateYmd(new Date(parsed));
	}
	if (!dateLabel && typeof mtimeMs === "number" && Number.isFinite(mtimeMs) && mtimeMs > 86_400_000) {
		dateLabel = formatDateYmd(new Date(mtimeMs));
	}

	return [formatLabel, dateLabel].filter(Boolean).join(" · ");
}

async function readerJson<T>(url: string, options: RequestInit): Promise<T> {
	const response = await fetch(url, options);
	if (!response.ok) {
		const text = await response.text();
		let reason = text;
		if (response.headers.get("content-type")?.includes("application/json")) {
			const body = JSON.parse(text) as { error?: string };
			reason = body.error ?? text;
		}
		throw new Error(reason || `HTTP ${response.status}`);
	}
	return await response.json() as T;
}

function FilePicker() {
	const t = useT();
	const { locale } = useI18n();
	const router = useRouter();
	const [roots, setRoots] = useState<LibraryRoot[]>();
	const [query, setQuery] = useState("");
	const [page, setPage] = useState(1);
	const [failure, setFailure] = useState("");
	const [loading, setLoading] = useState(false);
	const [libraryOpen, setLibraryOpen] = useState(false);
	useEffect(() => {
		if (!libraryOpen) return;
		const close = () => setLibraryOpen(false);
		window.addEventListener(LIBRARY_CLOSED_EVENT, close);
		openLibrary();
		return () => window.removeEventListener(LIBRARY_CLOSED_EVENT, close);
	}, [libraryOpen]);
	const refresh = useRef<AbortController>(null);
	const load = useCallback(async () => {
		refresh.current?.abort();
		const controller = new AbortController();
		refresh.current = controller;
		setLoading(true); setFailure("");
		try {
			const result = await readerJson<LibraryListing>("/api/library", { cache: "no-store", signal: controller.signal });
			if (!controller.signal.aborted) setRoots(result.roots);
		} catch (error) {
			if (!controller.signal.aborted) setFailure((error as Error).message);
		} finally {
			if (!controller.signal.aborted) setLoading(false);
		}
	}, []);
	useEffect(() => {
		let scan: AbortController | undefined;
		void load();
		const updateListing = (result: LibraryListing) => {
			refresh.current?.abort();
			setLoading(false);
			setFailure("");
			setRoots(result.roots);
		};
		const onAdded = async (event: Event) => {
			updateListing((event as CustomEvent<LibraryListing>).detail);
			scan?.abort();
			const controller = new AbortController();
			scan = controller;
			try {
				const result = await readerJson<LibraryListing>("/api/library?afterScan", { cache: "no-store", signal: controller.signal });
				if (!controller.signal.aborted) updateListing(result);
			} catch (error) {
				if (!controller.signal.aborted) setFailure((error as Error).message);
			}
		};
		window.addEventListener(LIBRARY_ADDED_EVENT, onAdded);
		return () => {
			window.removeEventListener(LIBRARY_ADDED_EVENT, onAdded);
			refresh.current?.abort();
			scan?.abort();
		};
	}, [load]);
	const files = useMemo(() => {
		const byPath = new Map<string, { file: LibraryRoot["files"][number]; processing: boolean; addedAt: string }>();
		for (const root of roots ?? []) {
			for (const file of root.files) {
				const entry = { file, processing: root.status === "scanning" || root.status === "embedding", addedAt: root.addedAt };
				const existing = byPath.get(file.filePath);
				if (!existing || existing.file.mtimeMs < file.mtimeMs || (existing.processing && !entry.processing)) byPath.set(file.filePath, entry);
			}
		}
		return [...byPath.values()].sort((a, b) => b.file.mtimeMs - a.file.mtimeMs);
	}, [roots]);
	const matching = useMemo(() => {
		const q = query.trim().toLocaleLowerCase();
		if (!q) return files;
		return files.filter(({ file }) => {
			const rawName = baseName(file.filePath).toLocaleLowerCase();
			const displayName = formatSourceDisplayTitle(baseName(file.filePath), { locale }).toLocaleLowerCase();
			return rawName.includes(q) || displayName.includes(q);
		});
	}, [files, query, locale]);
	const total = Math.max(1, Math.ceil(matching.length / FILES_PER_PAGE));
	const current = Math.min(page, total);
	const shown = matching.slice((current - 1) * FILES_PER_PAGE, current * FILES_PER_PAGE);
	const processing = roots?.some((root) => root.status === "scanning" || root.status === "embedding");
	return (
		<main className="mx-auto min-h-0 w-full max-w-3xl flex-1 overflow-y-auto px-5 py-6">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<h1 className="text-xl font-semibold">{t("read.pick")}</h1>
				<div className="flex gap-2">
					<button type="button" className="lh-button" disabled={loading} onClick={() => void load()}>{t("read.refresh")}</button>
					<button type="button" className="lh-button inline-flex items-center gap-1" data-testid="reader-add-folder" onClick={() => setLibraryOpen(true)}><FolderPlus className="size-4" />{t("read.addFolder")}</button>
				</div>
			</div>
			{libraryOpen && <LibraryHost />}
			<input className="mt-4 h-9 w-full rounded-md border bg-transparent px-3 text-sm" placeholder={t("read.search")} value={query}
				onChange={(e) => { setQuery(e.target.value); setPage(1); }} />
			{failure && <p role="alert" className="mt-3 text-sm text-destructive">{t("read.loadFailed", { reason: failure })}</p>}
			{!roots && loading && <p role="status" className="mt-6 text-muted-foreground">{t("read.loading")}</p>}
			{roots && files.length === 0 && <p role="status" className="mt-6 text-muted-foreground">{t(processing ? "read.processing" : "read.noFiles")}</p>}
			{files.length > 0 && matching.length === 0 && <p className="mt-6 text-muted-foreground">{t("read.noMatch")}</p>}
			{shown.length > 0 && <ul className="mt-4 divide-y rounded-lg border">
				{shown.map(({ file, processing, addedAt }) => {
					const displayTitle = formatSourceDisplayTitle(baseName(file.filePath), { locale });
					const metaLabel = formatLibraryFileMeta(file.filePath, addedAt, file.mtimeMs);
					return (
					<li key={file.filePath} className="flex items-center gap-2 hover:bg-accent/40">
						<button type="button" className="flex min-w-0 flex-1 items-start gap-3 px-4 py-2.5 text-left hover:bg-accent" data-testid="reader-file"
							onClick={() => router.push(sourceReaderHref(file.filePath))}>
							<FileText className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
							<span className="min-w-0 flex-1">
								<span className="block truncate font-medium">{displayTitle}</span>
								{metaLabel && <span className="block truncate text-xs text-muted-foreground" data-testid="reader-file-meta">{metaLabel}</span>}
							</span>
							{file.status === "ready" ? processing && <span className="shrink-0 text-xs text-muted-foreground">{t("read.processing")}</span>
								: <span className="shrink-0 text-xs text-muted-foreground" title={file.reason}>{t(`recall.library.${file.status}`)}</span>}
						</button>
						{file.studySourceId && (
							<Link
								href={sourceStudyHref(file.studySourceId)}
								onClick={(event) => event.stopPropagation()}
								data-testid="reader-file-study-link"
								className="mr-3 shrink-0 rounded-md border border-border px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
							>
								{locale === "zh-CN" ? "资料学习" : "Study"}
							</Link>
						)}
					</li>
					);
				})}
			</ul>}
			{total > 1 && <nav className="mt-4 flex items-center justify-between text-sm">
				<button type="button" className="lh-button" disabled={current === 1} onClick={() => setPage(current - 1)}>{t("read.prev")}</button>
				<span className="text-muted-foreground">{t("read.pageOf", { page: current, total })}</span>
				<button type="button" className="lh-button" disabled={current === total} onClick={() => setPage(current + 1)}>{t("read.next")}</button>
			</nav>}
		</main>
	);
}

interface Preview { title: string; page: number; totalPages: number; kind?: string; textMarkdown?: string; pageImageDataUrl?: string }

/** Batches of at most 8 paragraphs and about 4000 characters. */
function batches(paragraphs: string[]): number[][] {
	const out: number[][] = []; let current: number[] = []; let size = 0;
	paragraphs.forEach((p, i) => {
		if (current.length && (current.length >= 8 || size + p.length > 4000)) { out.push(current); current = []; size = 0; }
		current.push(i); size += p.length;
	});
	if (current.length) out.push(current);
	return out;
}

function Reader({ filePath, sourceId, initialPage, highlight, offset, length, node }: {
	filePath: string; sourceId: string | null; initialPage?: number; highlight?: number; offset: number; length: number; node: string | null;
}) {
	const t = useT();
	const { locale } = useI18n();
	const router = useRouter();
	const storageKey = `lh.read.page:${sourceId ?? filePath}`;
	const stored = (key: string) => typeof window === "undefined" ? null : localStorage.getItem(key);
	const [page, setPage] = useState(() => initialPage ?? (Number(stored(storageKey)) || 1));
	const [pageInput, setPageInput] = useState<string | null>(null);
	const [preview, setPreview] = useState<Preview>();
	const [previewError, setPreviewError] = useState("");
	const [retry, setRetry] = useState(0);
	const [bilingual, setBilingual] = useState(() => highlight === undefined && stored("lh.read.bilingual") !== "0");
	const [translations, setTranslations] = useState<Record<number, string | null>>({});
	// Originals with words split by PDF line breaks rejoined, as the translation call returns them.
	const [sources, setSources] = useState<Record<number, string>>({});
	const [articleElement, setArticleElement] = useState<HTMLElement | null>(null);
	const scroller = useRef<HTMLElement>(null);
	const anchoredParagraph = useRef<HTMLElement>(null);
	const displayTitle = formatSourceDisplayTitle(preview?.title ?? baseName(filePath), { locale });
	const wordActions = useMemo<SelectionAction[]>(() => {
		const askLabel = locale === "zh-CN" ? "问老师" : "Ask tutor";
		const askAction: SelectionAction = {
			id: "reader-ask-tutor",
			label: askLabel,
			ariaLabel: askLabel,
			icon: MessageSquarePlus,
			visible: () => true,
			onSelect: (capture) => {
				const selected = capture.selector.text.trim();
				if (!selected) return false;
				const ctx = selectionContext(capture.range).trim();
				const pageNo = preview?.page ?? page;
				const excerpt = ctx && ctx.length > selected.length + 20 && selected.length < 220
					? `${selected}\n\n（所在段上下文：${ctx.slice(0, 600)}）`
					: selected;
				const prompt = locale === "zh-CN"
					? `我在读《${displayTitle}》第 ${pageNo} 页时看到这段内容，请结合物理/原理背景帮我讲透：\n\n> ${excerpt.replace(/\n/g, "\n> ")}`
					: `I am reading "${displayTitle}" (p. ${pageNo}) and want to understand this passage clearly:\n\n> ${excerpt.replace(/\n/g, "\n> ")}`;
				sessionStorage.setItem(NEW_SESSION_DRAFT_STORAGE_KEY, prompt);
				router.push("/chat/new");
				return true;
			},
		};
		return [...createWordActions(t), askAction];
	}, [t, locale, displayTitle, preview?.page, page, router]);

	useEffect(() => {
		const controller = new AbortController();
		const offline = () => { controller.abort(); setPreviewError(t("read.offline")); };
		window.addEventListener("offline", offline, { once: true });
		setPreview(undefined); setPreviewError(""); setTranslations({}); setSources({});
		const url = sourceId
			? "/api/graph/sources/" + encodeURIComponent(sourceId) + "/text?page=" + page
			: "/api/library/preview?filePath=" + encodeURIComponent(filePath) + "&page=" + page;
		void readerJson<Preview>(url, { signal: controller.signal }).then((body) => {
			if (controller.signal.aborted) return;
			localStorage.setItem(storageKey, String(body.page));
			setPreview(body); scroller.current?.scrollTo({ top: 0 });
		}).catch((error: Error) => {
			if (!controller.signal.aborted) setPreviewError(error.message);
		}).finally(() => window.removeEventListener("offline", offline));
		return () => { controller.abort(); window.removeEventListener("offline", offline); };
	}, [filePath, sourceId, page, retry, storageKey, t]);
	const paragraphs = useMemo(() => readerParagraphs(preview?.textMarkdown ?? "", preview?.kind), [preview]);
	useEffect(() => {
		const paragraph = anchoredParagraph.current;
		if (!paragraph || page !== initialPage || highlight === undefined) return;
		const term = paragraphs[highlight]?.slice(offset, offset + length).trim().toLowerCase();
		let row: Element | undefined;
		const frame = requestAnimationFrame(() => {
			if (term) row = Array.from(paragraph.querySelectorAll("tr")).find((el) => el.textContent?.toLowerCase().includes(term));
			row?.classList.add("bg-amber-500/25");
			row?.setAttribute("data-source-match", "");
			const focus = row ?? paragraph;
			focus.scrollIntoView({ block: focus.clientHeight > window.innerHeight / 2 ? "start" : "center" });
		});
		return () => { cancelAnimationFrame(frame); row?.classList.remove("bg-amber-500/25"); row?.removeAttribute("data-source-match"); };
	}, [paragraphs, page, initialPage, highlight, offset, length]);
	// Foreign text is read in the interface language; Chinese text gets English, for writing practice.
	const target = useMemo(() => {
		const text = paragraphs.join("");
		return (text.match(/[一-鿿]/g)?.length ?? 0) > text.length * 0.3 ? "en" : locale;
	}, [paragraphs, locale]);

	// A batch still running when the page changes must not write into the new page.
	const liveParagraphs = useRef(paragraphs);
	liveParagraphs.current = paragraphs;
	const translateBatch = useCallback(async (indexes: number[]) => {
		setTranslations((prev) => { const next = { ...prev }; for (const i of indexes) delete next[i]; return next; });
		const body = await readerJson<{ paragraphs: string[]; source: string[] }>("/api/language/translate-batch", {
			method: "POST", headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ paragraphs: indexes.map((i) => paragraphs[i]), title: preview?.title, target }),
		}).catch(() => null);
		if (liveParagraphs.current !== paragraphs) return;
		if (body) setSources((prev) => { const next = { ...prev }; indexes.forEach((i, k) => { next[i] = body.source[k]!; }); return next; });
		setTranslations((prev) => { const next = { ...prev }; indexes.forEach((i, k) => { next[i] = body ? body.paragraphs[k]! : null; }); return next; });
	}, [paragraphs, preview?.title, target]);

	useEffect(() => {
		if (!bilingual || paragraphs.length === 0) return;
		let cancelled = false;
		void (async () => { for (const batch of batches(paragraphs)) { if (cancelled) return; await translateBatch(batch); } })();
		return () => { cancelled = true; };
	}, [bilingual, paragraphs, translateBatch]);

	const toggle = (on: boolean) => { setBilingual(on); localStorage.setItem("lh.read.bilingual", on ? "1" : "0"); };
	const total = preview?.totalPages ?? page;
	const current = preview?.page ?? page;
	const commitPageJump = () => {
		if (pageInput === null) return;
		const parsed = Number.parseInt(pageInput.trim(), 10);
		setPageInput(null);
		if (Number.isFinite(parsed)) {
			const clamped = Math.max(1, Math.min(total, parsed));
			if (clamped !== current) setPage(clamped);
		}
	};
	const batchOf = (i: number) => batches(paragraphs).find((b) => b.includes(i))!;

	return (
		<main ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
			<div className="sticky top-0 z-10 border-b bg-background/95 backdrop-blur">
				<div className="mx-auto flex max-w-3xl flex-wrap items-center gap-x-3 gap-y-2 px-5 py-2.5">
					<Link href="/read" className="text-sm text-primary underline underline-offset-4">{t("read.back")}</Link>
					{node && <Link href={"/?" + new URLSearchParams({ node })} className="text-sm text-primary underline underline-offset-4"
						data-testid="reader-back-to-graph">{t("graph.week2.backToGraph")}</Link>}
					<span className="min-w-0 flex-1 truncate font-semibold" title={displayTitle}>{displayTitle}</span>
					{preview && total > 1 && (
						<div className="flex items-center gap-1 rounded-md border px-1 py-0.5 text-xs" data-testid="reader-top-pager">
							<button type="button" aria-label={t("read.prev")} disabled={current <= 1}
								onClick={() => setPage(current - 1)}
								className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40">
								<ChevronLeft className="size-3.5" />
							</button>
							{pageInput !== null ? (
								<input
									type="text"
									inputMode="numeric"
									autoFocus
									aria-label={locale === "zh-CN" ? "跳转到页码" : "Jump to page"}
									value={pageInput}
									onChange={(e) => setPageInput(e.target.value.replace(/[^\d]/g, ""))}
									onBlur={commitPageJump}
									onKeyDown={(e) => {
										if (e.key === "Enter") commitPageJump();
										else if (e.key === "Escape") setPageInput(null);
									}}
									className="w-10 rounded bg-accent px-1 py-0.5 text-center font-medium text-foreground outline-none"
								/>
							) : (
								<button
									type="button"
									onClick={() => setPageInput(String(current))}
									title={locale === "zh-CN" ? "点击输入页码快速跳转" : "Click to jump to page"}
									className="rounded px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
								>
									{current} / {total}
								</button>
							)}
							<button type="button" aria-label={t("read.next")} disabled={current >= total}
								onClick={() => setPage(current + 1)}
								className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40">
								<ChevronRight className="size-3.5" />
							</button>
						</div>
					)}
					<div className="flex rounded-md border text-sm" role="group">
						<button type="button" aria-pressed={bilingual} onClick={() => toggle(true)} className={`px-2.5 py-1 ${bilingual ? "bg-accent font-medium" : "text-muted-foreground"}`}>{t("read.bilingual")}</button>
						<button type="button" aria-pressed={!bilingual} onClick={() => toggle(false)} className={`px-2.5 py-1 ${!bilingual ? "bg-accent font-medium" : "text-muted-foreground"}`}>{t("read.original")}</button>
					</div>
					<Link href="/words" className="text-sm text-primary underline underline-offset-4">{t("words.title")}</Link>
				</div>
			</div>
			<article ref={setArticleElement} className="lh-prose mx-auto max-w-3xl px-5 py-6" data-testid="reader-article">
				{!preview && !previewError && <p role="status" className="flex items-center gap-2 text-muted-foreground"><LoaderCircle className="size-4 animate-spin" />{t("read.loading")}</p>}
				{previewError && <p role="alert" className="text-destructive">
					{t("read.loadFailed", { reason: previewError })}{" "}
					<button type="button" className="underline" onClick={() => setRetry((count) => count + 1)}>{t("read.retry")}</button>
				</p>}
				{preview && paragraphs.length === 0 && (
					<>
						<p className="text-muted-foreground">{t("read.noText")}</p>
						{preview.pageImageDataUrl && <img src={preview.pageImageDataUrl} alt="" className="mt-4 w-full rounded border" />}
					</>
				)}
				{preview && paragraphs.length > 0 && <p className="mb-4 text-xs text-muted-foreground">{t("read.hint")}</p>}
				{paragraphs.map((text, i) => (
					<section key={`${page}:${i}`} ref={page === initialPage && i === highlight ? anchoredParagraph : undefined}
						data-testid={page === initialPage && i === highlight ? "reader-source-highlight" : undefined}
						className={page === initialPage && i === highlight ? "mb-5 scroll-mt-20 rounded-md bg-amber-500/15 p-2 ring-1 ring-amber-500/60" : "mb-5"}>
						<div data-source-message-id={`read-${page}-${i}`} data-word-block><MessageResponse>{sources[i] ?? text}</MessageResponse></div>
						{bilingual && (
							<div className="mt-1.5 border-l-2 border-primary/40 pl-3 text-muted-foreground" data-testid="reader-translation">
								{translations[i] === undefined
									? <p className="flex items-center gap-2 text-sm"><LoaderCircle className="size-3.5 animate-spin" />{t("read.translating")}</p>
									: translations[i] === null
										? <p className="text-sm text-destructive">{t("read.failed")} <button type="button" className="underline" onClick={() => void translateBatch(batchOf(i))}>{t("read.retry")}</button></p>
										: <MessageResponse>{translations[i]!}</MessageResponse>}
							</div>
						)}
					</section>
				))}
				{preview && (
					<nav className="mt-8 flex items-center justify-between border-t pt-4 text-sm">
						<button type="button" className="lh-button inline-flex items-center gap-1" disabled={current <= 1} onClick={() => setPage(current - 1)}><ChevronLeft className="size-4" />{t("read.prev")}</button>
						<span className="text-muted-foreground">{t("read.pageOf", { page: current, total })}</span>
						<button type="button" className="lh-button inline-flex items-center gap-1" disabled={current >= total} onClick={() => setPage(current + 1)}>{t("read.next")}<ChevronRight className="size-4" /></button>
					</nav>
				)}
			</article>
			<SelectionToolbar viewport={articleElement} actions={wordActions} />
			<WordTools source={{ title: preview?.title ?? baseName(filePath) }} />
		</main>
	);
}
