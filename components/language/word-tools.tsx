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
import { languageForText, useLanguageContext } from "./language-context";

export interface WordSource { title?: string; chatId?: string; url?: string; sourceId?: string }
interface WordRequest { kind: "translate" | "speak" | "save"; text: string; context: string; rect: DOMRect }
const EVENT = "lh:word-tools";

const SAVE_MAX_CHARS = 120;
const TRANSLATE_MAX_CHARS = 3000;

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
		{ id: "word-translate", label: t("words.translate"), ariaLabel: t("words.translateSelection"), icon: Languages, visible: () => true,
			disabledLabel: (c) => c.selector.text.length > TRANSLATE_MAX_CHARS ? t("words.shorten") : null, onSelect: request("translate") },
		{ id: "word-speak", label: t("words.speak"), ariaLabel: t("words.speakSelection"), icon: Volume2, visible: () => true,
			disabledLabel: (c) => c.selector.text.length > TRANSLATE_MAX_CHARS ? t("words.shorten") : null, onSelect: request("speak") },
		{ id: "word-save", label: t("words.save"), ariaLabel: t("words.saveSelection"), icon: BookmarkPlus, visible: () => true,
			disabledLabel: (c) => c.selector.text.length > SAVE_MAX_CHARS ? t("words.shorten") : null, onSelect: request("save") },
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
	const speech = useSpeech();
	const target = useLanguageContext()?.target;
	const { locale } = useI18n();
	useEffect(() => {
		const onRequest = (event: Event) => {
			const request = (event as CustomEvent<WordRequest>).detail;
			if (request.kind === "speak") void speech.speak(request.text, { lang: guessLanguage(request.text, target, locale) });
			else setCard(request);
		};
		window.addEventListener(EVENT, onRequest);
		return () => window.removeEventListener(EVENT, onRequest);
	}, [speech, target, locale]);
	if (!card) return null;
	return createPortal(<WordCard key={`${card.text}:${card.rect.top}`} request={card} source={source}
		lang={guessLanguage(card.text, target, locale)} onClose={() => setCard(null)} />, document.body);
}

interface Translation { translation: string; meaning: string; lang: string }

function WordCard({ request, source, lang, onClose }: { request: WordRequest; source?: WordSource; lang: string; onClose: () => void }) {
	const t = useT();
	const { locale } = useI18n();
	const speech = useSpeech();
	const target = useLanguageContext()?.target;
	const rootRef = useRef<HTMLDivElement>(null);
	const close = useCallback(() => onClose(), [onClose]);
	usePopoverDismiss(rootRef, true, close);
	const [result, setResult] = useState<Translation | null>(null);
	const [failed, setFailed] = useState(false);
	const [saving, setSaving] = useState<"form" | "busy" | "done" | "error" | null>(request.kind === "save" ? "form" : null);
	const [word, setWord] = useState(request.text.trim());
	const [meaning, setMeaning] = useState("");
	const [sentence, setSentence] = useState(() => sentenceOf(request.context, request.text));
	const [place, setPlace] = useState<React.CSSProperties>({ visibility: "hidden" });

	const translate = useCallback(() => {
		setFailed(false); setResult(null);
		void fetch("/api/language/translate", {
			method: "POST", headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ text: request.text, context: request.context, title: source?.title, target: locale }),
		}).then(async (response) => {
			if (!response.ok) throw new Error(String(response.status));
			const body = await response.json() as Translation;
			setResult(body);
			setMeaning((current) => current || body.meaning || body.translation);
		}).catch(() => setFailed(true));
	}, [request, source?.title, locale]);
	useEffect(() => { translate(); }, [translate]);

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
	}, [request.rect, result, failed, saving]);

	const wordLang = target ?? result?.lang ?? lang;
	const save = async () => {
		setSaving("busy");
		const response = await fetch("/api/language/notebook", {
			method: "POST", headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ word, lang: wordLang, meaning, sentence, source, native: locale }),
		}).catch(() => null);
		setSaving(response?.ok ? "done" : "error");
	};

	return (
		<div ref={rootRef} role="dialog" aria-label={t("words.translate")} data-testid="word-card"
			className="fixed z-50 max-h-[70vh] overflow-y-auto rounded-lg border bg-popover p-4 text-popover-foreground shadow-lg" style={place}>
			<div className="flex items-start gap-2">
				<p className="min-w-0 flex-1 font-semibold break-words">{request.text}</p>
				<button type="button" className="rounded p-1 text-muted-foreground hover:bg-accent" aria-label={t("words.speak")}
					onClick={() => void speech.speak(request.text, { lang: wordLang })}><Volume2 className="size-4" /></button>
				<button type="button" className="rounded p-1 text-muted-foreground hover:bg-accent" aria-label={t("words.close")} onClick={onClose}><X className="size-4" /></button>
			</div>
			<div className="mt-2 text-sm leading-relaxed">
				{failed ? (
					<p className="text-destructive">{t("words.failed")} <button type="button" className="underline" onClick={translate}>{t("words.retry")}</button></p>
				) : !result ? (
					<p className="flex items-center gap-2 text-muted-foreground"><LoaderCircle className="size-4 animate-spin" />{t("words.translating")}</p>
				) : (
					<>
						<p data-testid="word-translation">{result.translation}</p>
						{result.meaning && result.meaning !== result.translation && (
							<p className="mt-1 text-muted-foreground"><span className="mr-1 text-xs uppercase tracking-wide">{t("words.inContext")}</span>{result.meaning}</p>
						)}
					</>
				)}
			</div>
			{saving === null && request.text.length <= SAVE_MAX_CHARS && (
				<button type="button" className="lh-button mt-3 inline-flex items-center gap-1.5 text-sm" onClick={() => setSaving("form")}>
					<BookmarkPlus className="size-4" />{t("words.saveToNotebook")}
				</button>
			)}
			{(saving === "form" || saving === "busy" || saving === "error") && (
				<div className="mt-3 space-y-2 border-t pt-3 text-sm">
					<label className="block"><span className="text-xs text-muted-foreground">{t("words.word")}</span>
						<input className="mt-0.5 w-full rounded-md border bg-transparent px-2 py-1" value={word} onChange={(e) => setWord(e.target.value)} /></label>
					<label className="block"><span className="text-xs text-muted-foreground">{t("words.meaning")}</span>
						<textarea className="mt-0.5 w-full resize-y rounded-md border bg-transparent px-2 py-1" rows={2} value={meaning} onChange={(e) => setMeaning(e.target.value)} /></label>
					<label className="block"><span className="text-xs text-muted-foreground">{t("words.sentence")}</span>
						<textarea className="mt-0.5 w-full resize-y rounded-md border bg-transparent px-2 py-1" rows={3} value={sentence} onChange={(e) => setSentence(e.target.value)} /></label>
					{saving === "error" && <p className="text-destructive">{t("words.saveFailed")}</p>}
					<div className="flex justify-end gap-2">
						<button type="button" className="lh-button" onClick={onClose}>{t("words.cancel")}</button>
						<button type="button" className="lh-button lh-button-primary" data-testid="word-save" disabled={!word.trim() || !meaning.trim() || saving === "busy"} onClick={() => void save()}>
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
