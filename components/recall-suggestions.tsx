"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRightIcon } from "lucide-react";
import type { RecallResult } from "@/src/core";
import { RecallReasons, RecallSource, recallSourceLabel } from "@/components/recall-result";
import { SessionStarter } from "@/components/start-session";
import { useServerEvent, useServerResync } from "@/components/server-events";
import { useT } from "@/lib/i18n";

function errorReason(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function fetchRecall(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	const response = await fetch(input, init);
	if (response.ok) return response;
	const text = await response.text();
	let reason = text || `HTTP ${response.status}`;
	if (text && response.headers.get("content-type")?.includes("application/json")) {
		try {
			const body = JSON.parse(text) as { error?: unknown } | null;
			if (typeof body?.error === "string") reason = body.error;
		} catch { /* A malformed JSON response is still useful as plain text. */ }
	}
	throw new Error(reason);
}

type LoadState = { status: "loading" | "ready" } | { status: "failed"; reason: string };
type ActionError = { action: "feedback" | "start"; reason: string };

export function RecallSuggestions() {
	const t = useT();
	const router = useRouter();
	const [starter] = useState(() => new SessionStarter());
	const [results, setResults] = useState<RecallResult[]>([]);
	const [dismissed, setDismissed] = useState<string[]>([]);
	const [loadState, setLoadState] = useState<LoadState>({ status: "loading" });
	const [actionError, setActionError] = useState<ActionError | null>(null);
	const [starting, setStarting] = useState<string | null>(null);
	const [showAll, setShowAll] = useState(false);

	const refresh = useCallback(async () => {
		try {
			const response = await fetchRecall("/api/recall/suggestions", { cache: "no-store" });
			setResults(await response.json() as RecallResult[]);
			setLoadState({ status: "ready" });
		} catch (error) {
			setLoadState({ status: "failed", reason: errorReason(error) });
		}
	}, []);
	useEffect(() => { void refresh(); }, [refresh]);
	useServerEvent("turn-settled", () => void refresh());
	useServerEvent("sources-changed", () => void refresh());
	useServerResync(() => void refresh());

	const dismiss = async (id: string) => {
		setDismissed((items) => [...items, id]);
		setActionError(null);
		try {
			await fetchRecall("/api/recall/feedback", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ id }),
			});
		} catch (error) {
			setDismissed((items) => items.filter((item) => item !== id));
			setActionError({ action: "feedback", reason: errorReason(error) });
		}
	};

	const startLesson = async (result: RecallResult) => {
		setStarting(result.id);
		setActionError(null);
		try {
			const goal = t("recall.lessonGoal", {
				title: result.title,
				snippet: result.snippet,
				source: recallSourceLabel(result, t),
			});
			const target = await starter.start({ title: goal }, fetchRecall);
			router.push(target);
		} catch (error) {
			setActionError({ action: "start", reason: errorReason(error) });
		} finally {
			setStarting(null);
		}
	};

	const remaining = results.filter((result) => !dismissed.includes(result.id));
	const visible = showAll ? remaining : remaining.slice(0, 3);
	if (loadState.status === "ready" && visible.length === 0 && !actionError) return null;
	return (
		<section aria-label={t("recall.suggestions")} data-testid="recall-suggestions" className="mt-4 border-t border-border pt-3">
			<h3 className="text-xs font-medium text-muted-foreground">{t("recall.suggestions")}</h3>
			{loadState.status === "loading" && <p role="status" className="mt-2 text-xs text-muted-foreground">{t("recall.loading")}</p>}
			{loadState.status === "failed" && (
				<div className="mt-2 text-xs text-muted-foreground">
					<p role="alert" className="whitespace-pre-wrap break-words text-destructive">{t("recall.loadFailed", { reason: loadState.reason })}</p>
					<button type="button" className="lh-button mt-1" onClick={() => void refresh()}>{t("recall.retry")}</button>
				</div>
			)}
			{actionError && (
				<p role="alert" className="mt-2 whitespace-pre-wrap break-words text-xs text-destructive">
					{t(actionError.action === "feedback" ? "recall.feedbackFailed" : "recall.startFailed", { reason: actionError.reason })}
				</p>
			)}
			<ul className="mt-1 divide-y divide-border">
				{visible.map((result) => (
					<li key={result.id} data-recall-id={result.id} className="py-2.5">
						<button
							type="button"
							onClick={() => void startLesson(result)}
							disabled={starting !== null}
							className="group flex w-full items-start gap-2 rounded-md text-left text-sm font-medium
								transition-colors hover:text-primary focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60"
						>
							<span className="min-w-0 flex-1 break-words">{starting === result.id ? t("recall.starting") : result.title}</span>
							<ArrowRightIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
						</button>
						<RecallReasons result={result} compact />
						<RecallSource result={result} />
						<button
							type="button"
							onClick={() => void dismiss(result.id)}
							aria-label={t("recall.dismissLabel", { title: result.title })}
							className="mt-1.5 min-h-9 rounded px-1 text-xs text-muted-foreground transition-colors
								hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
						>
							{t("recall.dismiss")}
						</button>
					</li>
				))}
			</ul>
			{remaining.length > 3 && (
				<button
					type="button"
					onClick={() => setShowAll((prev) => !prev)}
					className="mt-1 min-h-9 rounded px-1 text-xs text-primary underline underline-offset-2"
				>
					{showAll ? "收起更多建议" : `查看更多建议（还有 ${remaining.length - 3} 条）`}
				</button>
			)}
		</section>
	);
}
