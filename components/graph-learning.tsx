"use client";

import { graphPins, type GraphNote, type GraphPin } from "@/src/core";
import { nextGraphProbe, type graphProbeCandidates } from "@/src/core";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import type { GraphContextPick } from "@/src/core";
import { sourceStudyHref } from "@/src/core/source-study";
import { SessionStarter } from "./start-session";
import { openModelPicker, selectedModelUnavailable, useModelSetup } from "./setup-cta";
import { SetupDialog } from "./setup-dialog";
import { ToolContentResponse } from "./ai-elements/message";
import type { ReviewEvent } from "@/src/core";
import { useServerEvent } from "./server-events";

type Mode = "teach" | "practice";
type Picks = readonly GraphContextPick[];
interface RecentSource { id: string; name: string }
interface SourceLesson extends RecentSource {
	total: number;
	propositions: Picks;
	attachment?: string;
	previousSessionId?: string;
}

const buttonClass = "lh-no-drag inline-flex min-h-11 shrink-0 items-center justify-center rounded-md border px-2.5 text-xs font-medium hover:bg-accent disabled:opacity-60";

async function readLesson<T>(query = "", signal?: AbortSignal): Promise<T> {
	const response = await fetch(`/api/graph/learn${query}`, { cache: "no-store", signal });
	if (!response.ok) throw new Error(await responseError(response, `HTTP ${response.status}`));
	return response.json();
}

async function responseError(response: Response, fallback: string): Promise<string> {
	const text = await response.text();
	if (!text) return fallback;
	try {
		const parsed = JSON.parse(text) as { error?: unknown };
		if (typeof parsed.error === "string" && parsed.error) return parsed.error;
	} catch { /* preserve a non-JSON error body */ }
	return text;
}

export function nodeSessionRequest(mode: Mode, propositions: Picks, title: string) {
	return {
		title,
		...(mode === "practice" ? { kind: "practice" as const } : {}),
		graphContext: { propositions },
	};
}

export function sourceSessionRequest(lesson: SourceLesson, title: string) {
	return { ...nodeSessionRequest("teach", lesson.propositions, title), lessonSourceId: lesson.id };
}

export function useLearningStart(withJourney?: (href: string) => string) {
	const t = useT();
	const router = useRouter();
	const { catalog, zeroKeys } = useModelSetup(true);
	const starter = useRef(new SessionStarter());
	const starting = useRef(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState(false);
	const [setup, setSetup] = useState(false);
	const run = async (action: () => Promise<void>) => {
		if (starting.current) return;
		if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
		starting.current = true;
		setBusy(true);
		setError(false);
		try { await action(); }
		catch { setError(true); }
		finally { starting.current = false; setBusy(false); }
	};
	const start = async (body: Parameters<SessionStarter["start"]>[0], prompt: string) => {
		const strong = catalog?.slots.strong?.model;
		if (zeroKeys || (catalog && !strong)) { setSetup(true); return; }
		if (strong && selectedModelUnavailable(catalog, `${strong.provider}:${strong.id}`)) {
			openModelPicker();
			return;
		}
		const href = await starter.current.start(body, fetch, JSON.stringify(catalog?.slots.strong), prompt);
		router.push(withJourney?.(href) ?? href);
	};
	return {
		busy, run, start,
		feedback: <>
			{error && <p role="alert" className="basis-full text-xs text-destructive">{t("graph.learn.error")}</p>}
			{setup && <SetupDialog open onClose={() => setSetup(false)} onDone={() => setSetup(false)} />}
		</>,
	};
}

export function NodeLearningActions({ node, selected, due, previousLessonId, withJourney, tutorRef, fromMap }: {
	node?: Pick<GraphContextPick, "id" | "name">;
	selected?: Picks;
	due?: boolean;
	previousLessonId?: string;
	withJourney?: (href: string) => string;
	tutorRef?: React.Ref<HTMLButtonElement>;
	fromMap?: boolean;
}) {
	const t = useT();
	const { busy, run, start, feedback } = useLearningStart(withJourney);
	const router = useRouter();
	const count = selected?.length ?? 0;
	const begin = (mode: Mode) => void run(async () => {
		const picks = node
			? (await readLesson<{ propositions: Picks }>(`?node=${encodeURIComponent(node.id)}&mode=${mode}`)).propositions
			: fromMap ? (await Promise.all((selected ?? []).map(async ({ id }) => {
				const { propositions } = await readLesson<{ propositions: Picks }>(`?node=${encodeURIComponent(id)}&mode=practice`);
				return propositions.find((item) => item.id === id);
			}))).filter((item) => item !== undefined) : selected ?? [];
		if (!picks.length) throw new Error("No propositions selected");
		const title = node
			? t(mode === "teach" ? "graph.learn.teachTitle" : "graph.learn.practiceTitle", { name: node.name })
			: t(mode === "teach" ? "graph.learn.teachSelected" : "graph.learn.practiceSelected", { n: count });
		const prompt = node
			? t(mode === "teach" ? "graph.learn.teachPrompt" : "graph.learn.practicePrompt", { name: node.name })
			: t(mode === "teach" ? "graph.learn.teachSelectedPrompt" : "graph.learn.practiceSelectedPrompt");
		await start(nodeSessionRequest(mode, picks, title), prompt);
	});
	return <div className="flex flex-wrap items-center gap-2" data-testid="node-learning-actions">
		<button ref={tutorRef} type="button" className={buttonClass} disabled={busy} onClick={() => {
			if (!previousLessonId) { begin("teach"); return; }
			const href = `/chat/${encodeURIComponent(previousLessonId)}`;
			router.push(withJourney?.(href) ?? href);
		}}>
		{fromMap && !node ? "学这一片" : node && fromMap && !previousLessonId ? "从这里上课" : node ? t(previousLessonId ? "graph.learn.resume" : "graph.learn.teach") : t("graph.learn.teachSelected", { n: count })}
		</button>
		<button type="button" className={buttonClass} disabled={busy} onClick={() => begin("practice")}>
			{fromMap ? node ? "复习这个点" : "考考这一片" : node ? t(due ? "graph.learn.review" : "graph.learn.practice") : t("graph.learn.practiceSelected", { n: count })}
		</button>
		{feedback}
	</div>;
}

export function SourceLearningAction({ source, recent = false }: { source: RecentSource; recent?: boolean }) {
	const t = useT();
	return <Link className={buttonClass} href={sourceStudyHref(source.id)} title={source.name}
		data-testid="source-learning" data-source-id={source.id}>
		{t(recent ? "graph.learn.start" : "graph.learn.source")}
	</Link>;
}

export function RecentImportedSources() {
	const t = useT();
	const [sources, setSources] = useState<RecentSource[]>([]);
	const [error, setError] = useState(false);
	const [revision, setRevision] = useState(0);
	useServerEvent("sources-changed", () => setRevision((value) => value + 1));
	useServerEvent("turn-settled", () => setRevision((value) => value + 1));
	useServerEvent("graph-changed", () => setRevision((value) => value + 1));
	useEffect(() => {
		let request: AbortController | undefined;
		const load = () => {
			request?.abort();
			const current = new AbortController();
			request = current;
			void readLesson<{ sources: RecentSource[] }>("", current.signal)
				.then((result) => { if (!current.signal.aborted) { setSources(result.sources); setError(false); } })
				.catch(() => { if (!current.signal.aborted) setError(true); });
		};
		load();
		window.addEventListener("lh:graph-revision", load);
		window.addEventListener("pageshow", load);
		return () => {
			request?.abort();
			window.removeEventListener("lh:graph-revision", load);
			window.removeEventListener("pageshow", load);
		};
	}, [revision]);
	if (!sources.length && !error) return null;
	return <section className="pointer-events-auto w-full max-w-[22rem] rounded-xl border bg-card p-2.5 shadow-sm"
		aria-label={t("graph.learn.recent")} data-testid="recent-imported-sources">
		<h2 className="px-1 text-xs font-medium">{t("graph.learn.recent")}</h2>
		{error && <p role="alert" className="px-1 text-xs text-destructive">{t("graph.learn.error")}</p>}
		<ul className="mt-1 divide-y">
			{sources.map((source) => <li key={source.id} className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 px-1">
				<Link href={sourceStudyHref(source.id)} className="min-w-[7rem] flex-1 truncate py-2 text-sm hover:underline" title={source.name}>{source.name}</Link>
				<SourceLearningAction source={source} recent />
			</li>)}
		</ul>
	</section>;
}

type StudyNode = { id: string; name: string; statement: string };

type Quiz = { id: string; question: string; options: string[] };
type QuizResult = { selectedIndex: number; correctIndex: number; explanation: string; event: ReviewEvent };
type DrawerLevel = 0 | 1 | 2;
type LightAction = "quiz" | "answer" | "ask" | "known";

async function lightAction<T>(action: LightAction, nodeId: string, signal: AbortSignal, fields = {}): Promise<T> {
	const response = await fetch("/api/graph/learn", {
		method: "POST", headers: { "Content-Type": "application/json" },
		signal, body: JSON.stringify({ action, nodeId, ...fields }),
	});
	if (!response.ok) throw new Error(await responseError(response, `HTTP ${response.status}`));
	return response.json();
}

export function setGraphNodeKnown(nodeId: string, known: boolean) {
	return lightAction<{ known: boolean }>("known", nodeId, AbortSignal.timeout(15_000), { known });
}

export function GraphLearningDrawer({ node, canLearn, known, knownBusy, routeOpen, due, stage, previousLessonId, onClose, onUpdated, onKnown, withJourney, premises, onNeighbor, routeAction, footer, confusions, pins, source, sourceHref, fromMap, children }: {
	node: Pick<GraphContextPick, "id" | "name"> & { statement?: string };
	confusions?: readonly StudyNode[];
	pins?: GraphPin[];
	source?: React.ReactNode;
	sourceHref?: string;
	fromMap?: boolean;
	canLearn: boolean;
	known: boolean;
	knownBusy: boolean;
	routeOpen?: boolean;
	onKnown: () => void;
	routeAction?: React.ReactNode;
	footer?: React.ReactNode;
	due: boolean;
	stage?: string;
	previousLessonId?: string;
	onClose: () => void;
	onUpdated: (correct: boolean) => void;
	withJourney: (href: string) => string;
	premises: readonly Pick<GraphContextPick, "id" | "name">[];
	onNeighbor: (id: string) => void;
	children: ReactNode;
}) {
	const t = useT();
	const [level, setLevel] = useState<DrawerLevel>(0);
	const [panel, setPanel] = useState<"quiz" | "ask">();
	const [quiz, setQuiz] = useState<Quiz>();
	const [contrastId, setContrastId] = useState<string>();
	const [result, setResult] = useState<QuizResult>();
	const [question, setQuestion] = useState("");
	const [answer, setAnswer] = useState("");
	const [busy, setBusy] = useState<LightAction>();
	const [error, setError] = useState<{ action: LightAction; message: string }>();
	const [keyboard, setKeyboard] = useState<{ inset: number; height: number }>();
	const request = useRef<AbortController | null>(null);
	const tutor = useRef<HTMLButtonElement>(null);
	const drag = useRef<{ y: number; moved: boolean } | null>(null);
	const scroller = useRef<HTMLDivElement>(null);
	useEffect(() => () => request.current?.abort(), []);
	useEffect(() => {
		const viewport = window.visualViewport;
		if (!viewport) return;
		const update = () => {
			const inset = Math.max(0, document.documentElement.clientHeight - viewport.height - viewport.offsetTop);
			setKeyboard(inset > 80 && viewport.scale === 1 ? { inset, height: viewport.height } : undefined);
		};
		viewport.addEventListener("resize", update);
		viewport.addEventListener("scroll", update);
		return () => { viewport.removeEventListener("resize", update); viewport.removeEventListener("scroll", update); };
	}, []);

	const run = async <T,>(action: LightAction, fields: object, apply: (data: T) => void) => {
		if (request.current) return;
		const controller = new AbortController();
		request.current = controller;
		setBusy(action);
		setError(undefined);
		try {
			const data = await lightAction<T>(action, node.id, controller.signal, fields);
			if (!controller.signal.aborted) apply(data);
		} catch (error) {
			if (!controller.signal.aborted) setError({ action, message: error instanceof Error ? error.message : String(error) });
		} finally {
			request.current = null;
			if (!controller.signal.aborted) setBusy(undefined);
		}
	};

	const openPanel = (next: "quiz" | "ask", contrast?: string) => {
		setPanel(next);
		setLevel(2);
		setError(undefined);
		if (scroller.current) scroller.current.scrollTop = 0;
		if (next === "quiz" && (!quiz || contrast !== contrastId) && !request.current) {
			setContrastId(contrast);
			setQuiz(undefined);
			setResult(undefined);
			void run<Quiz>("quiz", { contrastId: contrast }, setQuiz);
		}
	};
	const moveLevel = (step: number) => setLevel((current) => Math.min(2, Math.max(0, current + step)) as DrawerLevel);
	const height = keyboard ? Math.max(160, keyboard.height - 58) : level === 1 ? "min(52dvh, calc(100% - 3.75rem))"
		: level === 2 ? "min(85dvh, calc(100% - 3.75rem))" : undefined;
	return <aside data-graph-label-obstacle data-testid="graph-node-detail" data-node-id={node.id} data-learn-stage={stage} data-level={level}
		aria-label={node.name}
		style={{ "--drawer-height": height, "--drawer-bottom": keyboard ? `${keyboard.inset}px` : undefined } as React.CSSProperties}
		className={`lh-no-drag absolute inset-x-0 bottom-[var(--drawer-bottom,0px)] z-30 flex h-[var(--drawer-height,auto)] max-h-[calc(100%-3.75rem)] flex-col rounded-t-2xl border bg-card text-left shadow-lg sm:inset-x-auto sm:right-3 sm:bottom-auto sm:h-fit sm:w-[min(23.5rem,42%)] sm:rounded-xl ${routeOpen ? "sm:top-[6.5rem] sm:max-h-[calc(100%-7.25rem)]" : "sm:top-14 sm:max-h-[calc(100%-4.25rem)]"}`}>
		<header className="shrink-0 border-b px-3 pb-2">
			<div className="flex items-center justify-between gap-2">
				<h2 className="min-w-0 flex-1 truncate text-sm font-semibold" title={node.name}>{node.name}</h2>
				<button type="button" aria-label={t("graph.learn.drawerSize")} aria-expanded={level > 0}
					className="min-h-11 min-w-11 touch-none rounded-md text-lg text-muted-foreground hover:bg-accent sm:hidden"
					onPointerDown={(e) => {
						drag.current = { y: e.clientY, moved: false };
						e.currentTarget.setPointerCapture(e.pointerId);
					}}
					onPointerUp={(e) => {
						if (!drag.current) return;
						const dy = e.clientY - drag.current.y;
						if (Math.abs(dy) > 22) { drag.current.moved = true; moveLevel(dy < 0 ? 1 : -1); }
					}}
					onPointerCancel={() => { drag.current = null; }}
					onClick={() => {
						if (!drag.current?.moved) setLevel((current) => current === 2 ? 0 : (current + 1) as DrawerLevel);
						drag.current = null;
					}}>{level === 2 ? "⌄" : "⌃"}</button>
				<button type="button" aria-label={t("graph.learn.close")} onClick={onClose}
					className="size-11 shrink-0 rounded-md text-xl text-muted-foreground hover:bg-accent">×</button>
			</div>
			{canLearn && <div className="flex flex-wrap items-center gap-1.5">
				<NodeLearningActions node={node} due={due} previousLessonId={previousLessonId} withJourney={withJourney} tutorRef={tutor} fromMap={fromMap} />
				{sourceHref && <Link className={buttonClass} href={sourceHref}>看出处</Link>}
				<button type="button" className={buttonClass} onClick={() => openPanel("quiz")}>{t(known ? "graph.learn.confirm" : "graph.learn.quiz")}</button>
				<button type="button" className={buttonClass} onClick={() => openPanel("ask")}>{t("graph.learn.ask")}</button>
				<button type="button" className={buttonClass} aria-pressed={known} disabled={!!busy || knownBusy}
					onClick={onKnown}>{t(known ? "graph.learn.unmark" : "graph.learn.known")}</button>
			</div>}
			{!canLearn && sourceHref && <Link className={buttonClass} href={sourceHref}>看出处</Link>}
			{routeAction}
		</header>
		<div ref={scroller} className={`min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-3 ${level === 0 ? "hidden sm:block" : ""}`}>
			{canLearn && panel === "quiz" && <section aria-label={t(contrastId ? "graph.week2.contrastQuiz" : "graph.learn.quiz")} className="space-y-2 rounded-lg border bg-background p-3">
				{busy === "quiz" && <p role="status" className="text-sm text-muted-foreground">{t("graph.learn.preparing")}</p>}
				{quiz && <GraphQuizChoices quiz={quiz} result={result} busy={!!busy} onAnswer={(index) => {
					void run<QuizResult>("answer", { quizId: quiz.id, selectedIndex: index }, (data) => {
						setResult(data);
						onUpdated(data.event.correct === true);
					});
				}} />}
				{result && <div role="status" data-testid="graph-quiz-result" className="space-y-1 text-sm">
					<strong>{t(result.event.correct ? "graph.learn.correct" : "graph.learn.incorrect")}</strong>
					<p>{result.explanation}</p>
					{!result.event.correct && <>
						{premises.length > 0 && <div className="flex flex-wrap items-center gap-1">
							<span className="text-xs text-muted-foreground">{t("graph.learn.premises")}</span>
							{premises.map((entry) => <button type="button" className={buttonClass} key={entry.id}
								onClick={() => onNeighbor(entry.id)}>{entry.name}</button>)}
						</div>}
						<button type="button" className={buttonClass} onClick={() => tutor.current?.click()}>{t("graph.learn.explain")}</button>
					</>}
					<button type="button" className={`${buttonClass} ml-1`} disabled={!!busy} onClick={() => {
						setQuiz(undefined);
						setResult(undefined);
						void run<Quiz>("quiz", { contrastId }, setQuiz);
					}}>{t("graph.learn.quizAgain")}</button>
				</div>}
				{error?.action === "quiz" && <button type="button" className={buttonClass} onClick={() => openPanel("quiz", contrastId)}>
					{t("graph.learn.quizRetry")}</button>}
				{error?.action === "answer" && <p role="alert" className="text-xs text-destructive">{error.message}</p>}
			</section>}
			{canLearn && panel === "ask" && <section className="space-y-2 rounded-lg border bg-background p-3">
				<form className="flex items-end gap-2" onSubmit={(e) => {
					e.preventDefault();
					if (!question.trim()) return;
					void run<{ answer: string }>("ask", { question }, (data) => setAnswer(data.answer));
				}}>
					<textarea value={question} onChange={(e) => setQuestion(e.target.value)} rows={2}
						aria-label={t("graph.learn.ask")} placeholder={t("graph.learn.askPlaceholder")}
						className="min-h-11 min-w-0 flex-1 resize-y rounded-md border bg-card px-2 py-1.5 text-base" />
					<button type="submit" className={buttonClass} disabled={!!busy || !question.trim()}>{t("graph.learn.send")}</button>
				</form>
				{busy === "ask" && <p role="status" className="text-sm text-muted-foreground">{t("graph.learn.answering")}</p>}
				{error?.action === "ask" && <p role="alert" className="text-xs text-destructive">{error.message}</p>}
				{answer && <div data-testid="graph-quick-answer"><ToolContentResponse mode="static">{answer}</ToolContentResponse></div>}
			</section>}
			{canLearn && <GraphNodeNotes id={node.id} pins={pins} onSaved={() => onUpdated(false)} />}
			{canLearn && confusions && <section aria-label={t("graph.week2.confusions")} className="space-y-2" data-testid="graph-confusions">
				<h3 className="text-xs font-semibold text-muted-foreground">{t("graph.week2.confusions")}</h3>
				{!confusions.length && <p className="text-sm text-muted-foreground">{t("graph.week2.noConfusions")}</p>}
				{confusions.map((other) => <div key={other.id} className="space-y-2 rounded-lg border p-2">
					<div className="grid grid-cols-2 gap-2 text-xs">
						<div className="min-w-0 break-words"><strong>{node.name}</strong><p className="mt-1 line-clamp-4" title={node.statement}>{node.statement}</p></div>
						<div className="min-w-0 break-words border-l pl-2">
							<button type="button" className="text-left font-semibold text-primary underline" onClick={() => onNeighbor(other.id)}>{other.name}</button>
							<p className="mt-1 line-clamp-4" title={other.statement}>{other.statement}</p>
						</div>
					</div>
					<button type="button" className={buttonClass} disabled={!!busy} onClick={() => openPanel("quiz", other.id)}>
						{t("graph.week2.contrastQuiz")}
					</button>
				</div>)}
			</section>}
			{source}
			{children}
		</div>
		{footer}
		<div aria-hidden="true" className="shrink-0 pb-[env(safe-area-inset-bottom)] sm:hidden" />
	</aside>;
}

function GraphQuizChoices({ quiz, result, busy, onAnswer }: {
	quiz: Quiz; result?: QuizResult; busy: boolean; onAnswer: (index: number) => void;
}) {
	return <>
		<p className="break-words text-sm font-medium">{quiz.question}</p>
		<div className="grid gap-1.5">
			{quiz.options.map((option, index) => <button key={index} type="button"
				className={`${buttonClass} min-w-0 justify-start whitespace-normal break-words text-left ${result?.correctIndex === index ? "border-primary bg-accent" : ""}`}
				disabled={busy || !!result} data-quiz-option={index} onClick={() => onAnswer(index)}>{option}</button>)}
		</div>
	</>;
}

export function GraphNodeNotes({ id, pins, onSaved, suggestQuestion }: { id: string; pins?: GraphPin[]; onSaved: () => void; suggestQuestion?: boolean }) {
	const t = useT();
	const href = `/api/graph/nodes/${encodeURIComponent(id)}/notes`;
	const [note, setNote] = useState<GraphNote>({ text: "", pins: pins ?? [] });
	const [status, setStatus] = useState<"loading" | "ready" | "saving" | "saved" | "loadError" | "saveError">("loading");
	const [reload, setReload] = useState(0);
	const [trashOpen, setTrashOpen] = useState(false);
	const [trash, setTrash] = useState<Array<GraphNote & { id: string; trashedAt: string }>>([]);
	const [trashVersion, setTrashVersion] = useState(0);
	const [trashError, setTrashError] = useState<string>();
	const [saveError, setSaveError] = useState<string>();
	const request = useRef<AbortController | null>(null);
	useEffect(() => {
		const controller = new AbortController();
		void read().catch(() => { if (!controller.signal.aborted) setStatus("loadError"); });
		async function read() {
			const response = await fetch(href, { signal: controller.signal });
			if (!response.ok) throw new Error(await responseError(response, `HTTP ${response.status}`));
			const data: GraphNote = await response.json();
			if (suggestQuestion && !data.pins.some((pin) => pin === "question" || pin === "verify")) data.pins.push("question");
			if (!controller.signal.aborted) { setNote(data); setStatus("ready"); }
		}
		return () => controller.abort();
	}, [href, reload, suggestQuestion]);
	useEffect(() => {
		if (!trashOpen) return;
		const controller = new AbortController();
		void fetch(`${href}?view=trash`, { signal: controller.signal }).then(async (response) => {
			if (!response.ok) throw new Error(await response.text() || `HTTP ${response.status}`);
			const entries = await response.json();
			if (!controller.signal.aborted) setTrash(entries);
		}).catch((error: unknown) => {
			if (!controller.signal.aborted) setTrashError(error instanceof Error ? error.message : String(error));
		});
		return () => controller.abort();
	}, [href, trashOpen, trashVersion]);
	useEffect(() => () => request.current?.abort(), []);
	const update = (next: GraphNote) => { setNote(next); setStatus("ready"); };
	const busy = status === "loading" || status === "loadError" || status === "saving";
	const save = async (remove: boolean, restoreId?: string) => {
		if (request.current) return;
		const controller = new AbortController();
		request.current = controller;
		setStatus("saving");
		setSaveError(undefined);
		try {
			const response = await fetch(restoreId ? `${href}?restore=${encodeURIComponent(restoreId)}` : href, {
				method: restoreId ? "POST" : remove ? "DELETE" : "PUT", signal: controller.signal,
				...(remove || restoreId ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(note) }),
			});
			if (!response.ok) throw new Error(await responseError(response, `HTTP ${response.status}`));
			if (!controller.signal.aborted) {
				if (remove) setNote({ text: "", pins: [] });
				if (restoreId) setNote(await response.json());
				setTrashVersion((n) => n + 1);
				setStatus("saved");
				onSaved();
			}
		} catch (error) {
			if (!controller.signal.aborted) {
				setSaveError(error instanceof Error ? error.message : String(error));
				setStatus("saveError");
			}
		} finally { request.current = null; }
	};
	return <section className="space-y-2" data-testid="graph-node-notes">
		<h3 className="text-xs font-semibold text-muted-foreground">{t("graph.week2.notes")}</h3>
		<div className="flex flex-wrap gap-1">
			{graphPins.map((pin) => <button key={pin} type="button" className={`${buttonClass} ${note.pins.includes(pin) ? "border-primary bg-accent text-primary" : ""}`}
				aria-pressed={note.pins.includes(pin)} disabled={busy} onClick={() => update({ ...note,
					pins: note.pins.includes(pin) ? note.pins.filter((item) => item !== pin) : [...note.pins, pin],
				})}>{t(`graph.week2.pin.${pin}`)}</button>)}
		</div>
		<textarea aria-label={t("graph.week2.notes")} className="w-full min-w-0 resize-y rounded-md border bg-background p-2 text-base"
			rows={2} disabled={busy} value={note.text} onChange={(e) => update({ ...note, text: e.target.value })} />
		<div className="flex flex-wrap items-center gap-2">
			<button type="button" className={buttonClass} disabled={busy} onClick={() => void save(false)}>{t("graph.week2.save")}</button>
			<button type="button" className={buttonClass} disabled={busy || (!note.text && !note.pins.length)} onClick={() => void save(true)}>{t("graph.week2.clear")}</button>
			<button type="button" className={buttonClass} aria-expanded={trashOpen} onClick={() => { setTrashError(undefined); setTrashOpen(!trashOpen); }}>{t("graph.week2.trash")}</button>
			{status === "saved" && <span role="status" className="text-xs text-muted-foreground">{t("graph.week2.saved")}</span>}
			{status === "saveError" && <span role="alert" className="text-xs text-destructive">{saveError ?? t("graph.learn.lightError")}</span>}
			{status === "loadError" && <button type="button" className={buttonClass} onClick={() => { setStatus("loading"); setReload((n) => n + 1); }}>
				{t("graph.week2.retryNotes")}
			</button>}
		</div>
		{trashOpen && <div className="space-y-2 rounded-md border p-2 text-xs">
			{trashError && <p role="alert" className="text-destructive">{trashError}</p>}
			{trash.length === 0 && !trashError && <p className="text-muted-foreground">{t("graph.week2.trashEmpty")}</p>}
			{trash.map((entry) => <div key={entry.id} className="flex items-start justify-between gap-2">
				<div className="min-w-0 whitespace-pre-wrap break-words">
					{entry.text && <p>{entry.text}</p>}
					{entry.pins.map((pin) => t(`graph.week2.pin.${pin}`)).join(" · ")}
				</div>
				<button type="button" className={buttonClass} disabled={busy} onClick={() => void save(false, entry.id)}>{t("graph.week2.restore")}</button>
			</div>)}
		</div>}
	</section>;
}

export function GraphDiagnostic({ candidates, litIds, remaining, overviewAt, onUpdated }: {
	candidates: ReturnType<typeof graphProbeCandidates>;
	litIds: ReadonlySet<string>;
	remaining: number;
	overviewAt: number;
	onUpdated: (event: ReviewEvent) => void;
}) {
	const t = useT();
	const [baseline, setBaseline] = useState<{ lit: ReadonlySet<string>; remaining: number }>();
	const [answers, setAnswers] = useState<{ id: string; correct: boolean }[]>([]);
	const [nodeId, setNodeId] = useState<string>();
	const [quiz, setQuiz] = useState<Quiz>();
	const [result, setResult] = useState<QuizResult>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [finished, setFinished] = useState(false);
	const request = useRef<AbortController | null>(null);
	useEffect(() => () => request.current?.abort(), []);
	const run = async <T,>(action: LightAction, id: string, fields: object, apply: (data: T) => void) => {
		if (request.current) return;
		const controller = new AbortController();
		request.current = controller;
		setError(undefined); setBusy(true);
		try {
			const data = await lightAction<T>(action, id, controller.signal, fields);
			if (!controller.signal.aborted) apply(data);
		} catch (error) {
			if (!controller.signal.aborted) setError(error instanceof Error ? error.message : String(error));
		} finally {
			request.current = null;
			if (!controller.signal.aborted) setBusy(false);
		}
	};
	const open = (id: string) => {
		setNodeId(id); setQuiz(undefined); setResult(undefined);
		void run<Quiz>("quiz", id, {}, setQuiz);
	};
	const next = nextGraphProbe(candidates, answers);
	const ready = finished && !!result && overviewAt >= result.event.at;
	const newlyLit = baseline ? [...litIds].filter((id) => !baseline.lit.has(id)).length : 0;
	return <section className="space-y-2 rounded-lg border bg-background p-3" data-testid="graph-diagnostic">
		{!baseline && <button type="button" className={buttonClass} disabled={!next}
			onClick={() => { setBaseline({ lit: litIds, remaining }); if (next) open(next.id); }}>{t("graph.week2.probe")}</button>}
		{baseline && !finished && <>
			<h3 className="text-xs font-semibold text-muted-foreground">{t("graph.week2.probeQuestion", { n: result ? answers.length : answers.length + 1 })}</h3>
			{quiz && nodeId && <GraphQuizChoices quiz={quiz} result={result} busy={busy} onAnswer={(selectedIndex) => {
				void run<QuizResult>("answer", nodeId, { quizId: quiz.id, selectedIndex }, (data) => {
					setResult(data);
					setAnswers((prev) => [...prev, { id: nodeId, correct: data.event.correct === true }]);
					onUpdated(data.event);
				});
			}} />}
			{busy && !quiz && <p role="status" className="text-sm text-muted-foreground">{t("graph.learn.preparing")}</p>}
			{error && <p role="alert" className="text-xs text-destructive">{error}</p>}
			{error && !quiz && nodeId && <button type="button" className={buttonClass} onClick={() => open(nodeId)}>{t("graph.learn.quizRetry")}</button>}
			{result && <div role="status" className="space-y-1 text-sm">
				<strong>{t(result.event.correct ? "graph.learn.correct" : "graph.learn.incorrect")}</strong>
				<p>{result.explanation}</p>
				<button type="button" className={buttonClass} onClick={() => { if (next) open(next.id); else setFinished(true); }}>
					{t(next ? "graph.week2.probeNext" : "graph.week2.probeFinish")}
				</button>
			</div>}
		</>}
		{finished && <p role="status" className="text-sm font-medium" data-testid="graph-diagnostic-summary">
			{ready ? t(remaining < baseline!.remaining ? "graph.week2.probeShortened" : "graph.week2.probeSummary", { lit: newlyLit, remaining })
				: t("graph.week2.probeUpdating")}
		</p>}
	</section>;
}
