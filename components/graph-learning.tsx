"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { quoteFilePath, type GraphContextPick } from "@/src/core";
import { SessionStarter } from "./start-session";
import { openModelPicker, selectedModelUnavailable, useModelSetup } from "./setup-cta";
import { SetupDialog } from "./setup-dialog";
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

function useLearningStart() {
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
		router.push(await starter.current.start(body, fetch, JSON.stringify(catalog?.slots.strong), prompt));
	};
	return {
		busy, run, start,
		feedback: <>
			{error && <p role="alert" className="basis-full text-xs text-destructive">{t("graph.learn.error")}</p>}
			{setup && <SetupDialog open onClose={() => setSetup(false)} onDone={() => setSetup(false)} />}
		</>,
	};
}

export function NodeLearningActions({ node, selected }: { node?: Pick<GraphContextPick, "id" | "name">; selected?: Picks }) {
	const t = useT();
	const { busy, run, start, feedback } = useLearningStart();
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
		<button type="button" className={buttonClass} disabled={busy} onClick={() => begin("teach")}>
			{node ? t("graph.learn.teach") : t("graph.learn.teachSelected", { n: count })}
		</button>
		<button type="button" className={buttonClass} disabled={busy} onClick={() => begin("practice")}>
			{node ? t("graph.learn.practice") : t("graph.learn.practiceSelected", { n: count })}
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
