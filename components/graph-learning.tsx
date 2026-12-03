"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { quoteFilePath, type GraphContextPick } from "@/src/core";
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
	if (!response.ok) throw new Error("Learning context unavailable");
	return response.json();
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

function useLearningStart(withJourney?: (href: string) => string) {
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

export function NodeLearningActions({ node, selected, due, previousLessonId, withJourney, tutorRef }: {
	node?: Pick<GraphContextPick, "id" | "name">;
	selected?: Picks;
	due?: boolean;
	previousLessonId?: string;
	withJourney?: (href: string) => string;
	tutorRef?: React.Ref<HTMLButtonElement>;
}) {
	const t = useT();
	const { busy, run, start, feedback } = useLearningStart(withJourney);
	const router = useRouter();
	const count = selected?.length ?? 0;
	const begin = (mode: Mode) => void run(async () => {
		const picks = node
			? (await readLesson<{ propositions: Picks }>(`?node=${encodeURIComponent(node.id)}&mode=${mode}`)).propositions
			: selected ?? [];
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
			{node ? t(previousLessonId ? "graph.learn.resume" : "graph.learn.teach") : t("graph.learn.teachSelected", { n: count })}
		</button>
		<button type="button" className={buttonClass} disabled={busy} onClick={() => begin("practice")}>
			{node ? t(due ? "graph.learn.review" : "graph.learn.practice") : t("graph.learn.practiceSelected", { n: count })}
		</button>
		{feedback}
	</div>;
}

export function SourceLearningAction({ source, recent = false }: { source: RecentSource; recent?: boolean }) {
	const t = useT();
	const [choice, setChoice] = useState<SourceLesson>();
	const { busy, run, start, feedback } = useLearningStart();
	const startSource = async (lesson: SourceLesson) => {
		const title = t("graph.learn.sourceTitle", { name: lesson.name });
		const prompt = [
			t("graph.learn.sourcePrompt", { name: lesson.name }),
			lesson.total > lesson.propositions.length
				? t("graph.learn.sourceBatch", { n: lesson.propositions.length, total: lesson.total }) : "",
			lesson.attachment
				? t("graph.learn.sourceAttachment", { path: quoteFilePath(lesson.attachment) })
				: t("graph.learn.sourceExtracts"),
		].filter(Boolean).join("\n");
		await start(sourceSessionRequest(lesson, title), prompt);
	};
	return <div className="flex flex-wrap items-center gap-1.5" data-testid="source-learning" data-source-id={source.id}>
		{choice?.previousSessionId ? <>
			<Link className={buttonClass} href={`/chat/${encodeURIComponent(choice.previousSessionId)}`}>
				{t("graph.learn.resume")}
			</Link>
			<button type="button" className={buttonClass} disabled={busy} onClick={() => void run(() => startSource(choice))}>
				{t("graph.learn.newLesson")}
			</button>
		</> : <button type="button" className={buttonClass} disabled={busy}
			title={source.name} onClick={() => void run(async () => {
				const lesson = await readLesson<SourceLesson>(`?source=${encodeURIComponent(source.id)}`);
				if (lesson.previousSessionId) setChoice(lesson);
				else await startSource(lesson);
			})}>
			{t(recent ? "graph.learn.start" : "graph.learn.source")}
		</button>}
		{feedback}
	</div>;
}

export function RecentImportedSources() {
	const t = useT();
	const [sources, setSources] = useState<RecentSource[]>([]);
	const [error, setError] = useState(false);
	const [revision, setRevision] = useState(0);
	useServerEvent("sources-changed", () => setRevision((value) => value + 1));
	useServerEvent("turn-settled", () => setRevision((value) => value + 1));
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
				<span className="min-w-[7rem] flex-1 truncate text-sm" title={source.name}>{source.name}</span>
				<SourceLearningAction source={source} recent />
			</li>)}
		</ul>
	</section>;
}

type Quiz = { id: string; question: string; options: string[] };
type QuizResult = { selectedIndex: number; correctIndex: number; explanation: string; event: ReviewEvent };
type DrawerLevel = 0 | 1 | 2;
type LightAction = "quiz" | "answer" | "ask" | "known";

async function lightAction<T>(action: LightAction, nodeId: string, signal: AbortSignal, fields = {}): Promise<T> {
	const response = await fetch("/api/graph/learn", {
		method: "POST", headers: { "Content-Type": "application/json" },
		signal, body: JSON.stringify({ action, nodeId, ...fields }),
	});
	if (!response.ok) throw new Error("Learning action failed");
	return response.json();
}

export function setGraphNodeKnown(nodeId: string, known: boolean) {
	return lightAction<{ known: boolean }>("known", nodeId, AbortSignal.timeout(15_000), { known });
}

export function GraphLearningDrawer({ node, canLearn, known, knownBusy, routeOpen, due, stage, previousLessonId, onClose, onUpdated, onKnown, withJourney, premises, onNeighbor, routeAction, footer, children }: {
	node: Pick<GraphContextPick, "id" | "name">;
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
	const [result, setResult] = useState<QuizResult>();
	const [question, setQuestion] = useState("");
	const [answer, setAnswer] = useState("");
	const [busy, setBusy] = useState<LightAction>();
	const [error, setError] = useState<LightAction>();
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
		} catch {
			if (!controller.signal.aborted) setError(action);
		} finally {
			request.current = null;
			if (!controller.signal.aborted) setBusy(undefined);
		}
	};

	const openPanel = (next: "quiz" | "ask") => {
		setPanel(next);
		setLevel(2);
		setError(undefined);
		if (scroller.current) scroller.current.scrollTop = 0;
		if (next === "quiz" && !quiz) void run<Quiz>("quiz", {}, setQuiz);
	};
	const moveLevel = (step: number) => setLevel((current) => Math.min(2, Math.max(0, current + step)) as DrawerLevel);
	const height = keyboard ? Math.max(160, keyboard.height - 58) : level === 1 ? "min(52dvh, calc(100% - 3.75rem))"
		: level === 2 ? "min(75dvh, calc(100% - 3.75rem))" : undefined;
	return <aside data-testid="graph-node-detail" data-node-id={node.id} data-learn-stage={stage} data-level={level}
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
				<NodeLearningActions node={node} due={due} previousLessonId={previousLessonId} withJourney={withJourney} tutorRef={tutor} />
				<button type="button" className={buttonClass} onClick={() => openPanel("quiz")}>{t(known ? "graph.learn.confirm" : "graph.learn.quiz")}</button>
				<button type="button" className={buttonClass} onClick={() => openPanel("ask")}>{t("graph.learn.ask")}</button>
				<button type="button" className={buttonClass} aria-pressed={known} disabled={!!busy || knownBusy}
					onClick={onKnown}>{t(known ? "graph.learn.unmark" : "graph.learn.known")}</button>
			</div>}
			{routeAction}
		</header>
		<div ref={scroller} className={`min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-3 ${level === 0 ? "hidden sm:block" : ""}`}>
			{canLearn && panel === "quiz" && <section aria-label={t("graph.learn.quiz")} className="space-y-2 rounded-lg border bg-background p-3">
				{busy === "quiz" && <p role="status" className="text-sm text-muted-foreground">{t("graph.learn.preparing")}</p>}
				{quiz && <>
					<p className="text-sm font-medium">{quiz.question}</p>
					<div className="grid gap-1.5">
						{quiz.options.map((option, index) => <button key={index} type="button"
							className={`${buttonClass} justify-start whitespace-normal text-left ${result?.correctIndex === index ? "border-primary bg-accent" : ""}`}
							disabled={!!busy || !!result} data-quiz-option={index}
							onClick={() => void run<QuizResult>("answer", { quizId: quiz.id, selectedIndex: index }, (data) => {
								setResult(data);
								onUpdated(data.event.correct === true);
							})}>{option}</button>)}
					</div>
				</>}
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
						void run<Quiz>("quiz", {}, setQuiz);
					}}>{t("graph.learn.quizAgain")}</button>
				</div>}
				{error === "quiz" && <button type="button" className={buttonClass} onClick={() => openPanel("quiz")}>
					{t("graph.learn.quizRetry")}</button>}
				{error === "answer" && <p role="alert" className="text-xs text-destructive">{t("graph.learn.lightError")}</p>}
			</section>}
			{canLearn && panel === "ask" && <section className="space-y-2 rounded-lg border bg-background p-3">
				<form className="flex items-end gap-2" onSubmit={(e) => {
					e.preventDefault();
					if (!question.trim()) return;
					void run<{ answer: string }>("ask", { question }, (data) => setAnswer(data.answer));
				}}>
					<textarea value={question} onChange={(e) => setQuestion(e.target.value)} rows={2} maxLength={2000}
						aria-label={t("graph.learn.ask")} placeholder={t("graph.learn.askPlaceholder")}
						className="min-h-11 min-w-0 flex-1 resize-y rounded-md border bg-card px-2 py-1.5 text-base" />
					<button type="submit" className={buttonClass} disabled={!!busy || !question.trim()}>{t("graph.learn.send")}</button>
				</form>
				{busy === "ask" && <p role="status" className="text-sm text-muted-foreground">{t("graph.learn.answering")}</p>}
				{error === "ask" && <p role="alert" className="text-xs text-destructive">{t("graph.learn.lightError")}</p>}
				{answer && <div data-testid="graph-quick-answer"><ToolContentResponse mode="static">{answer}</ToolContentResponse></div>}
			</section>}
			{children}
		</div>
		{footer}
		<div aria-hidden="true" className="shrink-0 pb-[env(safe-area-inset-bottom)] sm:hidden" />
	</aside>;
}
