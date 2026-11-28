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
import { ChevronLeft, ChevronRight, FileText, FolderPlus, LoaderCircle } from "lucide-react";
import { useI18n, useT } from "@/lib/i18n";
import { TopBar } from "@/components/top-bar";
import { MessageResponse } from "@/components/ai-elements/message";
import { SelectionToolbar } from "@/components/selection-toolbar";
import { createWordActions, WordTools } from "@/components/language/word-tools";
import { readerParagraphs } from "@/components/language/reader-text";
import { LibraryHost } from "@/components/library-host";
import { openLibrary } from "@/components/library-events";

export default function ReadPage() {
	return <Suspense><ReadRoute /></Suspense>;
}

function ReadRoute() {
	const t = useT();
	const params = useSearchParams();
	const filePath = params.get("filePath");
	return (
		<div className="flex h-dvh min-w-0 flex-col">
			<TopBar><span>{t("read.title")}</span></TopBar>
			{filePath ? <Reader key={filePath} filePath={filePath} initialPage={Number(params.get("page")) || undefined} /> : <FilePicker />}
		</div>
	);
}

interface LibraryFile { filePath: string; mtimeMs: number; status: string }
const baseName = (p: string) => p.split(/[\\/]/).at(-1) ?? p;

function FilePicker() {
	const t = useT();
	const router = useRouter();
	const [files, setFiles] = useState<LibraryFile[]>();
	const [query, setQuery] = useState("");
	// Re-read every few seconds: a folder added from here appears as soon as it is scanned.
	useEffect(() => {
		const load = () => void fetch("/api/library").then((r) => r.json()).then((body: { roots: { files: LibraryFile[] }[] }) =>
			setFiles(body.roots.flatMap((root) => root.files).filter((f) => f.status === "ready").sort((a, b) => b.mtimeMs - a.mtimeMs)));
		load();
		const timer = setInterval(load, 5000);
		return () => clearInterval(timer);
	}, []);
	const shown = useMemo(() => {
		const q = query.trim().toLocaleLowerCase();
		return (files ?? []).filter((f) => !q || f.filePath.toLocaleLowerCase().includes(q)).slice(0, 200);
	}, [files, query]);
	return (
		<main className="mx-auto min-h-0 w-full max-w-3xl flex-1 overflow-y-auto px-5 py-6">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<h1 className="text-xl font-semibold">{t("read.pick")}</h1>
				<button type="button" className="lh-button inline-flex items-center gap-1" data-testid="reader-add-folder" onClick={() => openLibrary()}><FolderPlus className="size-4" />{t("read.addFolder")}</button>
			</div>
			<LibraryHost />
			<input className="mt-4 h-9 w-full rounded-md border bg-transparent px-3 text-sm" placeholder={t("read.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
			{files && files.length === 0 && <p className="mt-6 text-muted-foreground">{t("read.noFiles")}</p>}
			<ul className="mt-4 divide-y rounded-lg border">
				{shown.map((file) => (
					<li key={file.filePath}>
						<button type="button" className="flex w-full items-start gap-3 px-4 py-2.5 text-left hover:bg-accent" data-testid="reader-file"
							onClick={() => router.push(`/read?filePath=${encodeURIComponent(file.filePath)}`)}>
							<FileText className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
							<span className="min-w-0">
								<span className="block truncate font-medium">{baseName(file.filePath)}</span>
								<span className="block truncate text-xs text-muted-foreground">{file.filePath}</span>
							</span>
						</button>
					</li>
				))}
			</ul>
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

function Reader({ filePath, initialPage }: { filePath: string; initialPage?: number }) {
	const t = useT();
	const { locale } = useI18n();
	const storageKey = `lh.read.page:${filePath}`;
	const stored = (key: string) => typeof window === "undefined" ? null : localStorage.getItem(key);
	const [page, setPage] = useState(() => initialPage ?? (Number(stored(storageKey)) || 1));
	const [preview, setPreview] = useState<Preview>();
	const [bilingual, setBilingual] = useState(() => stored("lh.read.bilingual") !== "0");
	const [translations, setTranslations] = useState<Record<number, string | null>>({});
	// Originals with words split by PDF line breaks rejoined, as the translation call returns them.
	const [sources, setSources] = useState<Record<number, string>>({});
	const [articleElement, setArticleElement] = useState<HTMLElement | null>(null);
	const scroller = useRef<HTMLElement>(null);
	const wordActions = useMemo(() => createWordActions(t), [t]);

	useEffect(() => {
		localStorage.setItem(storageKey, String(page));
		setPreview(undefined); setTranslations({}); setSources({});
		void fetch(`/api/library/preview?filePath=${encodeURIComponent(filePath)}&page=${page}`).then((r) => r.json()).then((body: Preview) => {
			setPreview(body); scroller.current?.scrollTo({ top: 0 });
		});
	}, [filePath, page, storageKey]);

	const paragraphs = useMemo(() => readerParagraphs(preview?.textMarkdown ?? "", preview?.kind), [preview]);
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
		const response = await fetch("/api/language/translate-batch", {
			method: "POST", headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ paragraphs: indexes.map((i) => paragraphs[i]), title: preview?.title, target }),
		}).catch(() => null);
		const body = response?.ok ? await response.json() as { paragraphs: string[]; source: string[] } : null;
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
	const batchOf = (i: number) => batches(paragraphs).find((b) => b.includes(i))!;

	return (
		<main ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
			<div className="sticky top-0 z-10 border-b bg-background/95 backdrop-blur">
				<div className="mx-auto flex max-w-3xl flex-wrap items-center gap-x-4 gap-y-2 px-5 py-2.5">
					<Link href="/read" className="text-sm text-primary underline underline-offset-4">{t("read.back")}</Link>
					<span className="min-w-0 flex-1 truncate font-semibold" title={filePath}>{preview?.title ?? baseName(filePath)}</span>
					<div className="flex rounded-md border text-sm" role="group">
						<button type="button" aria-pressed={bilingual} onClick={() => toggle(true)} className={`px-2.5 py-1 ${bilingual ? "bg-accent font-medium" : "text-muted-foreground"}`}>{t("read.bilingual")}</button>
						<button type="button" aria-pressed={!bilingual} onClick={() => toggle(false)} className={`px-2.5 py-1 ${!bilingual ? "bg-accent font-medium" : "text-muted-foreground"}`}>{t("read.original")}</button>
					</div>
					<Link href="/words" className="text-sm text-primary underline underline-offset-4">{t("words.title")}</Link>
				</div>
			</div>
			<article ref={setArticleElement} className="lh-prose mx-auto max-w-3xl px-5 py-6" data-testid="reader-article">
				{!preview && <p className="flex items-center gap-2 text-muted-foreground"><LoaderCircle className="size-4 animate-spin" />{t("read.loading")}</p>}
				{preview && paragraphs.length === 0 && (
					<>
						<p className="text-muted-foreground">{t("read.noText")}</p>
						{preview.pageImageDataUrl && <img src={preview.pageImageDataUrl} alt="" className="mt-4 w-full rounded border" />}
					</>
				)}
				{preview && paragraphs.length > 0 && <p className="mb-4 text-xs text-muted-foreground">{t("read.hint")}</p>}
				{paragraphs.map((text, i) => (
					<section key={`${page}:${i}`} className="mb-5">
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
						<button type="button" className="lh-button inline-flex items-center gap-1" disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft className="size-4" />{t("read.prev")}</button>
						<span className="text-muted-foreground">{t("read.pageOf", { page, total })}</span>
						<button type="button" className="lh-button inline-flex items-center gap-1" disabled={page >= total} onClick={() => setPage(page + 1)}>{t("read.next")}<ChevronRight className="size-4" /></button>
					</nav>
				)}
			</article>
			<SelectionToolbar viewport={articleElement} actions={wordActions} />
			<WordTools source={{ title: preview?.title ?? baseName(filePath) }} />
		</main>
	);
}
