"use client";
/** THE WORD NOTEBOOK PAGE (ZX-07): saved words (reviewed in Quick review) and the translation glossary. */
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Pencil, RotateCcw, Trash2, Volume2 } from "lucide-react";
import { useI18n, useT } from "@/lib/i18n";
import { TopBar } from "@/components/top-bar";
import { useSpeech } from "@/components/speech/use-speech";
import { GlossaryEditor } from "@/components/language/glossary-editor";

interface Entry {
	id: string; word: string; lang: string; meaning: string; sentence?: string;
	source?: { title?: string; chatId?: string; url?: string; sourceId?: string };
	createdAt: string; deletedAt?: string; nextReview?: string; dueNow: boolean;
}

export default function WordsPage() {
	const t = useT();
	const [tab, setTab] = useState<"words" | "glossary">("words");
	return (
		<div className="flex h-dvh min-w-0 flex-col">
			<TopBar><span>{t("words.title")}</span></TopBar>
			<main className="mx-auto min-h-0 w-full max-w-3xl flex-1 overflow-y-auto px-5 py-6">
				<div className="mb-5 flex gap-1 border-b" role="tablist">
					{(["words", "glossary"] as const).map((key) => (
						<button key={key} type="button" role="tab" aria-selected={tab === key} onClick={() => setTab(key)}
							className={`-mb-px border-b-2 px-3 py-2 text-sm ${tab === key ? "border-primary font-semibold" : "border-transparent text-muted-foreground"}`}>
							{t(key === "words" ? "words.tabWords" : "words.tabGlossary")}
						</button>
					))}
				</div>
				{tab === "words" ? <WordList /> : <GlossaryEditor />}
			</main>
		</div>
	);
}

function languageLabel(lang: string, locale: string) {
	try { return new Intl.DisplayNames([locale], { type: "language" }).of(lang) ?? lang; } catch { return lang; }
}

function WordList() {
	const t = useT();
	const { locale } = useI18n();
	const speech = useSpeech();
	const [entries, setEntries] = useState<Entry[]>();
	const [dueToday, setDueToday] = useState(0);
	const [query, setQuery] = useState("");
	const [editing, setEditing] = useState<string | null>(null);
	const [binOpen, setBinOpen] = useState(false);
	const load = useCallback(async () => {
		const body = await fetch("/api/language/notebook").then((r) => r.json()) as { entries: Entry[]; dueToday: number };
		setEntries(body.entries); setDueToday(body.dueToday);
	}, []);
	useEffect(() => { void load(); }, [load]);

	const live = useMemo(() => (entries ?? []).filter((e) => !e.deletedAt), [entries]);
	const bin = useMemo(() => (entries ?? []).filter((e) => e.deletedAt), [entries]);
	const shown = useMemo(() => {
		const q = query.trim().toLocaleLowerCase();
		const list = q ? live.filter((e) => `${e.word} ${e.meaning} ${e.sentence ?? ""}`.toLocaleLowerCase().includes(q)) : live;
		const groups = new Map<string, Entry[]>();
		for (const entry of [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt))) groups.set(entry.lang, [...(groups.get(entry.lang) ?? []), entry]);
		return [...groups];
	}, [live, query]);

	const remove = async (id: string) => { await fetch(`/api/language/notebook/${id}`, { method: "DELETE" }); await load(); };
	const restore = async (id: string) => { await fetch(`/api/language/notebook/${id}/restore`, { method: "POST" }); await load(); };
	const date = (iso: string) => new Date(iso).toLocaleDateString(locale, { month: "short", day: "numeric", timeZone: "Asia/Shanghai" });

	if (!entries) return null;
	return (
		<>
			<div className="flex flex-wrap items-center gap-3">
				<input className="h-9 min-w-0 flex-1 rounded-md border bg-transparent px-3 text-sm" placeholder={t("words.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
				<span className="text-sm text-muted-foreground">{t("words.count", { n: live.length })} · {t("words.dueToday", { n: dueToday })}</span>
			</div>
			<p className="mt-2 text-sm text-muted-foreground">{t("words.reviewHint")} <Link href="/today" className="text-primary underline underline-offset-4">{t("companion.copy001")}</Link></p>
			{live.length === 0 && <p className="mt-8 text-muted-foreground">{t("words.empty")}</p>}
			{live.length > 0 && shown.length === 0 && <p className="mt-8 text-muted-foreground">{t("words.noMatch")}</p>}
			{shown.map(([lang, list]) => (
				<section key={lang} className="mt-6">
					<h2 className="mb-2 text-sm font-semibold text-muted-foreground">{languageLabel(lang, locale)} · {list.length}</h2>
					<ul className="divide-y rounded-lg border">
						{list.map((entry) => (
							<li key={entry.id} className="px-4 py-3" data-testid="word-row">
								<div className="flex items-start gap-2">
									<div className="min-w-0 flex-1">
										<div className="flex flex-wrap items-baseline gap-x-2">
											<span className="font-semibold">{entry.word}</span>
											<button type="button" className="translate-y-0.5 rounded p-0.5 text-muted-foreground hover:bg-accent" aria-label={t("words.listen")}
												onClick={() => void speech.speak(entry.word, { lang: entry.lang })}><Volume2 className="size-4" /></button>
											{entry.dueNow && <span className="rounded bg-primary/10 px-1.5 text-xs text-primary">{t("words.dueNow")}</span>}
										</div>
										{editing === entry.id
											? <EditForm entry={entry} onDone={async () => { setEditing(null); await load(); }} />
											: <>
												<p className="mt-0.5">{entry.meaning}</p>
												{entry.sentence && <p className="mt-1 text-sm text-muted-foreground"><Highlight text={entry.sentence} word={entry.word} /></p>}
												<p className="mt-1 text-xs text-muted-foreground">
													{entry.source?.title && <>{t("words.from")}：{entry.source.chatId ? <Link href={`/chat/${entry.source.chatId}`} className="underline underline-offset-2">{entry.source.title}</Link> : entry.source.title} · </>}
													{entry.nextReview && t("words.nextReview", { date: date(entry.nextReview) })}
												</p>
											</>}
									</div>
									{editing !== entry.id && <>
										<button type="button" className="rounded p-1 text-muted-foreground hover:bg-accent" aria-label={t("words.edit")} onClick={() => setEditing(entry.id)}><Pencil className="size-4" /></button>
										<button type="button" className="rounded p-1 text-muted-foreground hover:bg-accent" aria-label={t("words.delete")} onClick={() => void remove(entry.id)}><Trash2 className="size-4" /></button>
									</>}
								</div>
							</li>
						))}
					</ul>
				</section>
			))}
			{bin.length > 0 && (
				<section className="mt-8">
					<button type="button" className="text-sm text-muted-foreground underline underline-offset-4" onClick={() => setBinOpen(!binOpen)}>{t("words.bin", { n: bin.length })}</button>
					{binOpen && (
						<ul className="mt-2 divide-y rounded-lg border">
							{bin.map((entry) => (
								<li key={entry.id} className="flex items-center gap-2 px-4 py-2 text-sm">
									<span className="min-w-0 flex-1 truncate"><span className="font-medium">{entry.word}</span> <span className="text-muted-foreground">{entry.meaning}</span></span>
									<button type="button" className="lh-button inline-flex items-center gap-1" onClick={() => void restore(entry.id)}><RotateCcw className="size-3.5" />{t("words.restore")}</button>
								</li>
							))}
						</ul>
					)}
				</section>
			)}
		</>
	);
}

function Highlight({ text, word }: { text: string; word: string }) {
	const at = text.toLocaleLowerCase().indexOf(word.toLocaleLowerCase());
	if (at < 0) return <>{text}</>;
	return <>{text.slice(0, at)}<mark className="rounded bg-primary/15 px-0.5 text-inherit">{text.slice(at, at + word.length)}</mark>{text.slice(at + word.length)}</>;
}

function EditForm({ entry, onDone }: { entry: Entry; onDone: () => Promise<void> }) {
	const t = useT();
	const [meaning, setMeaning] = useState(entry.meaning);
	const [sentence, setSentence] = useState(entry.sentence ?? "");
	const save = async () => {
		await fetch(`/api/language/notebook/${entry.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ meaning, sentence }) });
		await onDone();
	};
	return (
		<div className="mt-2 space-y-2 text-sm">
			<label className="block"><span className="text-xs text-muted-foreground">{t("words.meaning")}</span>
				<textarea className="mt-0.5 w-full rounded-md border bg-transparent px-2 py-1" rows={2} value={meaning} onChange={(e) => setMeaning(e.target.value)} /></label>
			<label className="block"><span className="text-xs text-muted-foreground">{t("words.sentence")}</span>
				<textarea className="mt-0.5 w-full rounded-md border bg-transparent px-2 py-1" rows={3} value={sentence} onChange={(e) => setSentence(e.target.value)} /></label>
			<div className="flex gap-2">
				<button type="button" className="lh-button lh-button-primary" disabled={!meaning.trim()} onClick={() => void save()}>{t("words.saveButton")}</button>
				<button type="button" className="lh-button" onClick={() => void onDone()}>{t("words.cancel")}</button>
			</div>
		</div>
	);
}
