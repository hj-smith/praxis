"use client";
/**
 * SELECTION WORD TOOLS (ZX-07, 2026-11-29): Translate · Read aloud · Save
 * word, for any page with a SelectionToolbar. The toolbar actions only
 * announce a request (a window event); the page mounts ONE <WordTools/>,
 * inside its language context, which speaks or opens the word card. So a
 * page adds the tools with one line and the actions stay context-free.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { BookmarkPlus, Languages, LoaderCircle, Volume2, X } from "lucide-react";
import { useI18n, useT, englishT, type T } from "@/lib/i18n";
import { useSpeech } from "@/components/speech/use-speech";
import { usePopoverDismiss } from "@/components/popover-dismiss";
import type { SelectionAction } from "@/components/selection-toolbar";
import { languageForText, languageJson, useLanguageContext, useLanguageReady } from "./language-context";

export interface WordSource { title?: string; chatId?: string; url?: string; sourceId?: string }
interface WordRequest { kind: "translate" | "speak" | "save"; text: string; context: string; rect: DOMRect }
const EVENT = "lh:word-tools";

/** The paragraph around a selection (its block), the sense-giving context. */
export function selectionContext(range: Range): string {
	const node = range.commonAncestorContainer;
	const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
	const block = element?.closest("p, li, td, th, blockquote, h1, h2, h3, h4, h5, h6, pre, [data-word-block], [data-source-message-id]");
	return (block?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 1500);
}

/** The sentence of the context that holds the selection. */
export function sentenceOf(context: string, text: string): string {
	const sentences = context.split(/(?<=[.!?。！？])\s*/u);
	const hit = sentences.find((s) => s.includes(text.trim()));
	return (hit ?? context).trim().slice(0, 400);
}

export function openWordTools(request: WordRequest) {
	window.dispatchEvent(new CustomEvent<WordRequest>(EVENT, { detail: request }));
}

export function createWordActions(t: T = englishT): SelectionAction[] {
	const request = (kind: WordRequest["kind"]) => (capture: { range: Range; selector: { text: string } }) => {
		openWordTools({ kind, text: capture.selector.text, context: selectionContext(capture.range), rect: capture.range.getBoundingClientRect() });
		return true;
	};
	return [
		{ id: "word-translate", label: t("words.translate"), ariaLabel: t("words.translateSelection"), icon: Languages, visible: () => true, onSelect: request("translate") },
		{ id: "word-speak", label: t("words.speak"), ariaLabel: t("words.speakSelection"), icon: Volume2, visible: () => true, onSelect: request("speak") },
		{ id: "word-save", label: t("words.save"), ariaLabel: t("words.saveSelection"), icon: BookmarkPlus, visible: () => true, onSelect: request("save") },
	];
}

/** The text's language: the session's target, else its script, else English for Latin text. */
function guessLanguage(text: string, target: string | undefined, locale: string) {
	if (target) return target;
	const byScript = languageForText(text, "");
	return byScript || (/[A-Za-z]/.test(text) ? "en" : locale);
}

export function WordTools({ source }: { source?: WordSource }) {
	const [card, setCard] = useState<WordRequest | null>(null);
	const { speak, error, clearError } = useSpeech();
	const t = useT();
	const target = useLanguageContext()?.target;
	const languageReady = useLanguageReady();
	const { locale } = useI18n();
	useEffect(() => {
		const onRequest = (event: Event) => {
			const request = (event as CustomEvent<WordRequest>).detail;
			if (request.kind === "speak") {
				if (languageReady) void speak(request.text, { lang: guessLanguage(request.text, target, locale) }).catch(() => { /* displayed below */ });
			} else setCard(request);
		};
		window.addEventListener(EVENT, onRequest);
		return () => window.removeEventListener(EVENT, onRequest);
	}, [speak, target, locale, languageReady]);
	return <>
		{error && createPortal(
			<div className="fixed bottom-4 right-4 z-50 flex max-w-[min(24rem,calc(100vw-2rem))] items-start gap-2 rounded-lg border bg-popover p-3 text-sm shadow-lg">
				<p role="alert" className="text-destructive">{t("words.speechFailed")} {error}</p>
				<button type="button" aria-label={t("words.close")} onClick={clearError}><X className="size-4" /></button>
			</div>, document.body)}
		{card && createPortal(<WordCard key={`${card.text}:${card.rect.top}`} request={card} source={source}
			lang={languageReady ? guessLanguage(card.text, target, locale) : undefined} onClose={() => setCard(null)} />, document.body)}
	</>;
}

interface Translation { translation: string; meaning: string; lang: string }

function WordCard({ request, source, lang, onClose }: { request: WordRequest; source?: WordSource; lang: string | undefined; onClose: () => void }) {
	const t = useT();
	const { locale } = useI18n();
	const speech = useSpeech();
	const target = useLanguageContext()?.target;
	const rootRef = useRef<HTMLDivElement>(null);
	const close = useCallback(() => onClose(), [onClose]);
	usePopoverDismiss(rootRef, true, close);
	const [result, setResult] = useState<Translation | null>(null);
	const [failed, setFailed] = useState("");
	const [saving, setSaving] = useState<"form" | "busy" | "done" | "error" | null>(request.kind === "save" ? "form" : null);
	const [word, setWord] = useState(request.text.trim());
	const [saveError, setSaveError] = useState("");
	const [meaning, setMeaning] = useState<string>();
	const [sentence, setSentence] = useState(() => sentenceOf(request.context, request.text));
	const [place, setPlace] = useState<React.CSSProperties>({ visibility: "hidden" });

	const translate = useCallback((signal?: AbortSignal) => {
		setFailed(""); setResult(null);
		void languageJson<Translation>("/api/language/translate", {
			method: "POST", headers: { "Content-Type": "application/json" }, signal,
			body: JSON.stringify({ text: request.text, context: request.context, title: source?.title, target: locale }),
		}).then((body) => {
			if (signal?.aborted) return;
			setResult(body);
		}).catch((error: unknown) => {
			if (!signal?.aborted) setFailed(error instanceof Error ? error.message : String(error));
		});
	}, [request, source?.title, locale]);
	useEffect(() => {
		const controller = new AbortController();
		translate(controller.signal);
		return () => controller.abort();
	}, [translate]);

	// Below the selection; above it when there is no room; inside the viewport.
	useLayoutEffect(() => {
		const box = rootRef.current;
		if (!box) return;
		const width = Math.min(380, window.innerWidth - 32);
		const left = Math.min(Math.max(16, request.rect.left), window.innerWidth - width - 16);
		const below = request.rect.bottom + 8;
		const height = box.offsetHeight;
		const top = below + height > window.innerHeight - 16 && request.rect.top - height - 8 > 16 ? request.rect.top - height - 8 : Math.min(below, window.innerHeight - height - 16);
		setPlace({ left, top: Math.max(16, top), width });
	}, [request.rect, result, failed, saving, speech.error]);

	const wordLang = target ?? result?.lang ?? lang;
	const effectiveLang = wordLang || guessLanguage(word, target, locale) || locale;
	const draftMeaning = meaning ?? (result?.meaning || result?.translation || "");
	const save = async () => {
		setMeaning(draftMeaning);
		setSaving("busy");
		try {
			await languageJson("/api/language/notebook", {
				method: "POST", headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ word, lang: effectiveLang, meaning: draftMeaning, sentence, source, native: locale }),
			});
			setSaving("done");
		} catch (error) {
			setSaveError(error instanceof Error ? error.message : String(error));
			setSaving("error");
		}
	};

	return (
		<div ref={rootRef} role="dialog" aria-label={t("words.translate")} data-testid="word-card"
			className="fixed z-50 max-h-[70vh] overflow-y-auto rounded-lg border bg-popover p-4 text-popover-foreground shadow-lg" style={place}>
			<div className="flex items-start gap-2">
				<p className="min-w-0 flex-1 font-semibold break-words">{request.text}</p>
				<button type="button" className="rounded p-1 text-muted-foreground hover:bg-accent" aria-label={t("words.speak")} disabled={!wordLang}
					onClick={() => void speech.speak(request.text, { lang: wordLang }).catch(() => { /* displayed below */ })}><Volume2 className="size-4" /></button>
				<button type="button" className="rounded p-1 text-muted-foreground hover:bg-accent" aria-label={t("words.close")} onClick={onClose}><X className="size-4" /></button>
			</div>
			{speech.error && <p role="alert" className="mt-2 text-sm text-destructive">{t("words.speechFailed")} {speech.error}</p>}
			<div className="mt-2 text-sm leading-relaxed">
				{failed ? (
					<p role="alert" className="text-destructive">{t("words.failed")} {failed} <button type="button" className="underline" onClick={() => translate()}>{t("words.retry")}</button></p>
				) : !result ? (
					<p className="flex items-center gap-2 text-muted-foreground"><LoaderCircle className="size-4 animate-spin" />{t("words.translating")}</p>
				) : (
					<>
						<p className="whitespace-pre-wrap break-words" data-testid="word-translation">{result.translation}</p>
						{result.meaning && result.meaning !== result.translation && (
							<p className="mt-1 text-muted-foreground"><span className="mr-1 text-xs uppercase tracking-wide">{t("words.inContext")}</span>{result.meaning}</p>
						)}
					</>
				)}
			</div>
			{saving === null && (
				<button type="button" className="lh-button mt-3 inline-flex items-center gap-1.5 text-sm" onClick={() => setSaving("form")}>
					<BookmarkPlus className="size-4" />{t("words.saveToNotebook")}
				</button>
			)}
			{(saving === "form" || saving === "busy" || saving === "error") && (
				<div className="mt-3 space-y-2 border-t pt-3 text-sm">
					<label className="block"><span className="text-xs text-muted-foreground">{t("words.word")}</span>
						<input className="mt-0.5 w-full rounded-md border bg-transparent px-2 py-1" value={word} onChange={(e) => setWord(e.target.value)} /></label>
					<label className="block"><span className="text-xs text-muted-foreground">{t("words.meaning")}</span>
						<textarea className="mt-0.5 w-full resize-y rounded-md border bg-transparent px-2 py-1" rows={2} value={draftMeaning} onChange={(e) => setMeaning(e.target.value)} /></label>
					<label className="block"><span className="text-xs text-muted-foreground">{t("words.sentence")}</span>
						<textarea className="mt-0.5 w-full resize-y rounded-md border bg-transparent px-2 py-1" rows={3} value={sentence} onChange={(e) => setSentence(e.target.value)} /></label>
					{saving === "error" && <p role="alert" className="text-destructive">{t("words.saveFailed")} {saveError}</p>}
					<div className="flex justify-end gap-2">
						<button type="button" className="lh-button" onClick={onClose}>{t("words.cancel")}</button>
						<button type="button" className="lh-button lh-button-primary" data-testid="word-save" disabled={saving === "busy"} onClick={() => void save()}>
							{saving === "busy" ? t("words.saving") : t("words.saveButton")}
						</button>
					</div>
				</div>
			)}
			{saving === "done" && (
				<p className="mt-3 border-t pt-3 text-sm">{t("words.saved")} <Link href="/words" className="text-primary underline underline-offset-4">{t("words.openNotebook")}</Link></p>
			)}
		</div>
	);
}
