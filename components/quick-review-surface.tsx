"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, Check, ChevronRight, Eye, RotateCcw } from "lucide-react";
import { HostMarkdown } from "@/components/host-markdown";
import { stashOpeningPrompt } from "@/components/opening-prompt";
import { useI18n } from "@/lib/i18n";

export type QuickCardKind = "perturbation" | "boundary" | "spot_error" | "discrimination" | "single_step" | "reverse_mechanism" | "recall_flip";
export interface QuickReviewOption { value: string; label: string }
export interface QuickReviewCard {
	itemId: string;
	nodeId: string;
	nodeName: string;
	partnerId?: string;
	partnerName?: string;
	kind: QuickCardKind;
	prompt: string;
	options?: QuickReviewOption[];
	correctValue?: string;
	answer: string;
	takeaways: string[];
	estimatedSeconds: number;
	source: "prepared" | "fallback";
	invokedPremiseIds: string[];
	due: string;
	retrievability: number | null;
	isHub: boolean;
}
export interface QuickReviewQueueResponse {
	budgetMinutes: number;
	estimatedTotalSeconds: number;
	dueTotal: number;
	deferredCount: number;
	cards: QuickReviewCard[];
	recommendedRetention: { hub: number; standard: number; cmrr?: number };
}

type DeepPracticeSeed = { title: string; kind: "practice" | "teach"; graphContext: { propositions: Array<{ id: string; name: string; statement: string }> }; openingPrompt: string };
type SubmitResponse = { ok: true; deepPracticeSeed?: DeepPracticeSeed };

const budgets = [5, 15, 30] as const;
export function quickReviewQueueUrl(budget: 5 | 15 | 30, locale: string, groupKey?: string): string {
	const params = new URLSearchParams({ budget: String(budget), locale });
	if (groupKey) params.set("groupKey", groupKey);
	return `/api/review/quick?${params}`;
}

export function quickReviewSubmitPayload(card: QuickReviewCard, grade: 1 | 2 | 3 | 4, correct: boolean, latencySeconds: number, needDeepPractice = false) {
	return {
		itemId: card.itemId, nodeId: card.nodeId, ...(card.partnerId ? { partnerId: card.partnerId } : {}),
		cardKind: card.kind, grade, correct, latencySeconds: Math.max(0, Math.round(latencySeconds)),
		invokedPremiseIds: card.invokedPremiseIds, needDeepPractice,
	};
}

/** Rewrite legacy derivation-heavy deep-practice prompts into intuitive
 *  judgment and engineering/experimental scenario application prompts. */
export function normalizeDeepPracticePrompt(prompt: string, nodeName: string, locale: string): string {
	const asksDerivation = /完整推导|手推|推导题|derivation/i.test(prompt);
	if (!asksDerivation) return prompt;
	return locale === "zh-CN"
		? `围绕「${nodeName}」换一个贴近实际工程或实验的新场景出题练习：先说明适用边界，重点考查直观判断与机制运用，不需要手推长公式。`
		: `Create a scenario-based practice question on "${nodeName}" grounded in an engineering or experimental context: state the boundary conditions first and focus on intuitive judgment and mechanism application rather than long hand derivations.`;
}

const readError = async (response: Response, fallback: string) => {
	const body = await response.json().catch(() => null) as { error?: string } | null;
	return body?.error || `${fallback}（HTTP ${response.status}）`;
};

export function QuickReviewSurface() {
	const router = useRouter();
	const search = useSearchParams();
	const { locale } = useI18n();
	const requestedBudget = Number(search.get("budget"));
	const initialBudget = (budgets.includes(requestedBudget as 5 | 15 | 30) ? requestedBudget : 5) as 5 | 15 | 30;
	const [budget, setBudget] = useState<5 | 15 | 30>(initialBudget);
	const groupKey = search.get("groupKey") ?? undefined;
	useEffect(() => { setBudget(initialBudget); }, [initialBudget]);
	const [queue, setQueue] = useState<QuickReviewQueueResponse>();
	const [index, setIndex] = useState(0);
	const [revealed, setRevealed] = useState(false);
	const [selectedValue, setSelectedValue] = useState<string>();
	const [selectedCorrect, setSelectedCorrect] = useState<boolean>();
	const [error, setError] = useState("");
	const [loading, setLoading] = useState(true);
	const [submitting, setSubmitting] = useState(false);
	const [completed, setCompleted] = useState(false);
	const [elapsedSeconds, setElapsedSeconds] = useState(0);
	const cardStartedAt = useRef(0);
	const roundStartedAt = useRef(0);

	const load = useCallback(async (nextBudget = budget) => {
		setLoading(true);
		setError("");
		try {
			const response = await fetch(quickReviewQueueUrl(nextBudget as 5 | 15 | 30, locale, groupKey), { cache: "no-store" });
			if (!response.ok) throw new Error(await readError(response, locale === "zh-CN" ? "轻复习加载失败" : "Quick review could not load"));
			const next = await response.json() as QuickReviewQueueResponse;
			setQueue(next);
			setIndex(0);
			setRevealed(false);
			setSelectedValue(undefined);
			setSelectedCorrect(undefined);
			setCompleted(false);
			roundStartedAt.current = Date.now();
			cardStartedAt.current = Date.now();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setLoading(false);
		}
	}, [budget, groupKey, locale]);

	useEffect(() => { void load(); }, [load]);

	const card = queue?.cards[index];
	const advance = useCallback(() => {
		if (!queue) return;
		if (index + 1 >= queue.cards.length) {
			setElapsedSeconds(Math.max(0, Math.round((Date.now() - roundStartedAt.current) / 1000)));
			setCompleted(true);
			return;
		}
		setIndex(value => value + 1);
		setRevealed(false);
		setSelectedValue(undefined);
		setSelectedCorrect(undefined);
		cardStartedAt.current = Date.now();
	}, [index, queue]);

	const submit = useCallback(async (grade: 1 | 2 | 3 | 4, correct: boolean, needDeepPractice = false) => {
		if (!card || submitting) return;
		setSubmitting(true);
		setError("");
		const latencySeconds = (Date.now() - cardStartedAt.current) / 1000;
		if (!needDeepPractice) advance();
		try {
			const response = await fetch("/api/review/quick", {
				method: "POST", headers: { "Content-Type": "application/json" },
				body: JSON.stringify(quickReviewSubmitPayload(card, grade, correct, latencySeconds, needDeepPractice)),
			});
			if (!response.ok) throw new Error(await readError(response, locale === "zh-CN" ? "这道卡片没有记上" : "This card could not be recorded"));
			const result = await response.json() as SubmitResponse;
			if (needDeepPractice && result.deepPracticeSeed) {
				const seed = result.deepPracticeSeed;
				const chat = await fetch("/api/chats", {
					method: "POST", headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ title: seed.title, ...(seed.kind === "practice" ? { kind: "practice" } : {}), graphContext: seed.graphContext }),
				});
				if (!chat.ok) throw new Error(await readError(chat, locale === "zh-CN" ? "深度练习入口打开失败" : "Deep practice could not open"));
				const created = await chat.json() as { id?: string };
				if (!created.id) throw new Error(locale === "zh-CN" ? "深度练习入口打开失败" : "Deep practice could not open");
				const openingPrompt = normalizeDeepPracticePrompt(seed.openingPrompt, card.nodeName, locale);
				if (!stashOpeningPrompt(created.id, openingPrompt)) throw new Error(locale === "zh-CN" ? "深度练习入口打开失败" : "Deep practice could not open");
				router.push(`/chat/${created.id}`);
				return;
			}
			// The next card was already made visible before this silent write.
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSubmitting(false);
		}
	}, [advance, card, locale, router, submitting]);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (!card || completed || submitting || event.metaKey || event.ctrlKey || event.altKey) return;
			if (event.key === " " && !card.options) {
				event.preventDefault();
				setRevealed(value => !value);
				return;
			}
			if (card.options && !revealed && /^[1-4]$/.test(event.key)) {
				const option = card.options[Number(event.key) - 1];
				if (!option) return;
				event.preventDefault();
				setSelectedValue(option.value);
				setSelectedCorrect(option.value === card.correctValue);
				setRevealed(true);
				return;
			}
			if (!card.options && revealed && /^[1-4]$/.test(event.key)) {
				event.preventDefault();
				void submit(Number(event.key) as 1 | 2 | 3 | 4, Number(event.key) >= 3);
				return;
			}
			if (card.options && revealed && event.key === "Enter") {
				event.preventDefault();
				void submit(selectedCorrect ? 4 : 1, selectedCorrect === true);
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [card, completed, revealed, selectedCorrect, submit, submitting]);

	if (loading) return <ReviewFrame><p role="status" className="text-sm text-muted-foreground">{locale === "zh-CN" ? "正在准备轻复习…" : "Preparing a quick review…"}</p></ReviewFrame>;
	if (error && !queue) return <ReviewFrame><div role="alert" className="space-y-3"><p>{error}</p><button className="lh-button" onClick={() => void load()}>{locale === "zh-CN" ? "重试" : "Retry"}</button></div></ReviewFrame>;
	if (!queue || queue.cards.length === 0) return <ReviewFrame><div className="space-y-3 text-center"><p>{locale === "zh-CN" ? "现在没有适合这轮的卡片。" : "There are no cards for this round yet."}</p><button className="lh-button" onClick={() => router.push("/")}>{locale === "zh-CN" ? "回首页" : "Back home"}</button></div></ReviewFrame>;
	if (completed) return <ReviewFrame><div data-testid="quick-review-complete" className="w-full max-w-md space-y-5 text-center"><div className="mx-auto flex size-12 items-center justify-center rounded-full bg-primary/10 text-primary"><Check className="size-6" /></div><h1 className="text-2xl font-semibold">{locale === "zh-CN" ? "这一轮完成了" : "Round complete"}</h1><p className="text-sm text-muted-foreground">{locale === "zh-CN" ? `已复习 ${queue.cards.length} 张 · 用时约 ${Math.max(1, Math.round(elapsedSeconds / 60))} 分钟` : `${queue.cards.length} cards · about ${Math.max(1, Math.round(elapsedSeconds / 60))} minutes`}</p>{error && <p role="alert" className="text-sm text-destructive">{error}</p>}<div className="flex justify-center gap-2"><button className="lh-button" onClick={() => void load(5)}><RotateCcw className="size-4" />{locale === "zh-CN" ? "再刷 3 分钟" : "Another 3 minutes"}</button><button className="lh-button" onClick={() => router.push("/")}>{locale === "zh-CN" ? "回首页" : "Back home"}</button></div></div></ReviewFrame>;
	if (!card) return <ReviewFrame><p role="status">{locale === "zh-CN" ? "这轮已经结束。" : "This round is complete."}</p></ReviewFrame>;

	const progressPct = queue.cards.length > 0 ? Math.min(100, Math.round(((index + (revealed ? 1 : 0)) / queue.cards.length) * 100)) : 0;

	return <ReviewFrame>
		<div data-testid="quick-review-surface" className="w-full max-w-2xl">
			<div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
				<div className="flex items-center gap-3">
					<button type="button" onClick={() => router.push("/")} className="inline-flex items-center gap-1 text-muted-foreground transition-colors hover:text-foreground">
						<ArrowLeft className="size-3.5" />
						<span>{locale === "zh-CN" ? "回首页" : "Home"}</span>
					</button>
					<div className="inline-flex items-center gap-1 rounded-full border border-border/80 bg-card/80 p-0.5" role="group" aria-label={locale === "zh-CN" ? "切换时长" : "Switch budget"}>
						{budgets.map((mins) => (
							<button
								key={mins}
								type="button"
								disabled={submitting}
								onClick={() => { if (mins !== budget) setBudget(mins); }}
								className={`rounded-full px-2.5 py-0.5 transition-colors ${mins === budget ? "bg-foreground text-background font-medium" : "text-muted-foreground hover:text-foreground"}`}
							>
								{mins} {locale === "zh-CN" ? "分" : "m"}
							</button>
						))}
					</div>
				</div>
				<span>
					{index + 1} / {queue.cards.length}
					{queue.dueTotal > queue.cards.length && (
						<span className="ml-1.5 text-muted-foreground/80">
							{locale === "zh-CN" ? `（共 ${queue.dueTotal} 项到期）` : `(${queue.dueTotal} due total)`}
						</span>
					)}
				</span>
			</div>
			<div className="mb-5 h-1 w-full overflow-hidden rounded-full bg-border/60"><div className="h-full rounded-full bg-primary transition-all duration-300" style={{ width: `${progressPct}%` }} /></div>
			{error && <p role="alert" className="mb-3 text-sm text-destructive">{error}</p>}
			<article className="rounded-2xl border border-border bg-card p-6 shadow-sm sm:p-9">
				<p className="mb-5 text-xs font-medium uppercase tracking-wider text-muted-foreground">{card.partnerName ? `${card.nodeName} ↔ ${card.partnerName}` : card.nodeName}</p>
				<div data-testid="quick-review-prompt" className="lh-prose min-h-28 text-lg leading-relaxed"><HostMarkdown text={card.prompt} /></div>
				{card.options && <div className="mt-7 grid gap-2" role="group" aria-label={locale === "zh-CN" ? "选择答案" : "Answer options"}>
					{card.options.slice(0, 4).map((option, optionIndex) => {
						const isSelected = selectedValue === option.value;
						const isCorrect = option.value === card.correctValue;
						const tone = revealed && isCorrect
							? "border-success bg-success/10"
							: isSelected
								? isCorrect ? "border-success bg-success/10" : "border-destructive bg-destructive/10"
								: revealed
									? "border-border/60 opacity-75"
									: "border-border hover:bg-accent";
						return <button key={option.value} type="button" data-option-key={optionIndex + 1} aria-pressed={isSelected} disabled={revealed || submitting} onClick={() => { if (revealed) return; setSelectedValue(option.value); setSelectedCorrect(isCorrect); setRevealed(true); }} className={`flex items-start gap-3 rounded-xl border px-4 py-3 text-left transition-colors ${tone}`}><kbd className="mt-0.5 rounded border px-1.5 py-0.5 text-xs text-muted-foreground">{optionIndex + 1}</kbd><span className="min-w-0 flex-1"><HostMarkdown text={option.label} /></span></button>;
					})}
				</div>}
				{!card.options && !revealed && <div className="mt-7 flex items-center justify-between gap-3">
					<button type="button" data-testid="quick-review-reveal" onClick={() => setRevealed(true)} className="lh-button">
						<Eye className="size-4" />
						<span>{locale === "zh-CN" ? "显示答案" : "Show answer"}</span>
						<kbd className="ml-1 rounded border border-current/25 px-1.5 py-0.5 text-[11px] opacity-80">{locale === "zh-CN" ? "空格" : "Space"}</kbd>
					</button>
					<span className="text-xs text-muted-foreground">{locale === "zh-CN" ? "先在脑中过一遍要点，再翻看答案" : "Recall the key point first, then reveal"}</span>
				</div>}
				{revealed && <div data-testid="quick-review-answer" className="mt-7 border-t border-border pt-5"><p className={`mb-3 text-sm font-semibold ${selectedCorrect === false ? "text-destructive" : "text-success"}`}>{card.options ? selectedCorrect ? (locale === "zh-CN" ? "答对了" : "Correct") : (locale === "zh-CN" ? "再看一眼" : "Take another look") : (locale === "zh-CN" ? "参考要点" : "Key answer")}</p><HostMarkdown text={card.answer} />{card.takeaways.length > 0 && <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-muted-foreground">{card.takeaways.map(takeaway => <li key={takeaway}><HostMarkdown text={takeaway} /></li>)}</ul>}</div>}
				{!card.options && revealed && <div className="mt-6 grid grid-cols-4 gap-2">{([1, 2, 3, 4] as const).map(grade => <button key={grade} type="button" disabled={submitting} onClick={() => void submit(grade, grade >= 3)} className="rounded-lg border border-border px-2 py-2 text-sm hover:bg-accent"><span className="block font-semibold">{grade}</span><span className="text-xs text-muted-foreground">{["没记住", "有点卡", "记住了", "秒懂"][grade - 1]}</span></button>)}</div>}
				<div className="mt-7 flex flex-wrap items-center justify-between gap-3"><button type="button" disabled={submitting} onClick={() => void submit(selectedCorrect ? 4 : 1, selectedCorrect === true, true)} className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">{locale === "zh-CN" ? "展开讲 / 换个场景练" : "Explain more / practice a scenario"}</button>{card.options && revealed && <button type="button" disabled={submitting} onClick={() => void submit(selectedCorrect ? 4 : 1, selectedCorrect === true)} className="lh-button"><span>{locale === "zh-CN" ? "下一题" : "Next"}</span><ChevronRight className="size-4" /></button>}</div>
			</article>
			<p className="mt-3 text-center text-xs text-muted-foreground">{card.options ? (revealed ? (locale === "zh-CN" ? "按 Enter 进入下一题" : "Press Enter for next card") : (locale === "zh-CN" ? "按 1–4 键快速作答" : "Press 1–4 to answer")) : (revealed ? (locale === "zh-CN" ? "按 1–4 键记录掌握程度" : "Press 1–4 to rate recall") : (locale === "zh-CN" ? "按空格键翻看答案" : "Press Space to reveal answer"))}</p>
		</div>
	</ReviewFrame>;
}

function ReviewFrame({ children }: { children: React.ReactNode }) {
	return <main className="flex min-h-dvh items-center justify-center bg-background px-4 py-8 text-foreground">{children}</main>;
}
