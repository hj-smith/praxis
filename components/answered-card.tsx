"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useI18n } from "@/lib/i18n";
import { ConfidenceRail } from "@/components/confidence-rail";
import { GlyphMark } from "@/components/ui/glyph-mark";
import { StatusBadge } from "@/components/ui/status-badge";
import { SubmittedImages } from "./submitted-images";
import { ThinkingBlock } from "@/components/thinking-block";
import { useDisclosure } from "@/components/disclosure-store";
import { blurAfterPointerClick } from "@/components/focus-hygiene";
import { PathText } from "@/components/file-path-chip";
import { cn } from "@/lib/utils";
import { ToolContentResponse } from "@/components/ai-elements/message";
import type { QuestionAnswerData } from "@/src/core";
import { answeredOptionLetters, answerForPresentation, parseAskInput, parseQuizInput } from "@/src/core";
import { useAppearance } from "@/components/settings/appearance";
import { questionCardLabel, questionCardStandIn } from "@/components/question-dock";
import {
	ANSWER_COLUMN_INSET_CSS,
	COLUMN_GAP_CSS,
	layoutFontKey,
	questionCardGeometry,
	rootRem,
} from "@/components/question-layout";
import { useQuestionLayout, type QuestionLayoutRequest } from "@/components/use-question-layout";

/** The nearest scrolling ancestor (the transcript), for "near the screen". */
function scrollParent(el: HTMLElement): HTMLElement | null {
	for (let p = el.parentElement; p; p = p.parentElement) {
		if (/(auto|scroll)/.test(getComputedStyle(p).overflowY)) return p;
	}
	return null;
}
import { AnswerResponse } from "./answer-inputs/answer-response";
import { QuestionPrompt } from "./answer-inputs/question-prompt";
import { assessmentItems } from "./answer-inputs/assessment-items";

const copy = {
	en: {
		awaitingReview: "Awaiting review", skipped: "skipped", thinking: "YOUR THINKING",
		probe: "Probe", recall: "Recall", prediction: "Prediction", check: "Check", explain: "Explain", question: "Question",
		didntKnow: "didn't know", correct: "correct", incorrect: "incorrect", answeredDontKnow: "Answered “I don't know”.",
		hideWhy: "Hide explanation", why: "View full explanation",
		answer: "Answer", hideAnswer: "Hide answer", referencePrefix: "Answer: ",
	},
	"zh-CN": {
		awaitingReview: "等待评价", skipped: "已跳过", thinking: "你的思路",
		probe: "摸底", recall: "回忆", prediction: "预测", check: "检查", explain: "解释", question: "提问",
		didntKnow: "尚不清楚", correct: "正确", incorrect: "不正确", answeredDontKnow: "已回答“我不知道”。",
		hideWhy: "收起解析", why: "查看完整解析",
		answer: "参考答案", hideAnswer: "收起参考答案", referencePrefix: "参考答案：",
	},
};

/**
 * Static rendering of an answered question (tool part in `output-available`).
 *
 * Quiz answers are GRADED: ✓/✗ marks, the correct answers, and the
 * explanation. Ask answers are NOT graded — a plain record of what was said.
 * (The v1 bug this pins: ask answers must never get quiz grading UI.)
 * Explain answers are graded by the MODEL in its next reply, not by the
 * client — the card reveals his answer, the committed correct answer, and
 * the explanation, with NO verdict chips (owner ruling 2026-09-27).
 */
export function AnsweredCard({ answer: savedAnswer, input, toolCallId, inline = false }: { answer: QuestionAnswerData; input?: unknown; toolCallId?: string; inline?: boolean }) {
	const labels = copy[useI18n().locale];
	const answer = answerForPresentation(savedAnswer, input);
	const optionLetters = answeredOptionLetters(savedAnswer, input);
	const [whyOpen, setWhyOpen] = useDisclosure("why");

	// ADAPT QUESTION LAYOUT on the record (owner, session-appearance-layout):
	// an answered question gets two columns exactly when its question card
	// did — the same solver, measured on a stand-in of the question card
	// (questionCardStandIn) built from this card's own rendered markdown,
	// at the same reference width. The card stays full transcript width:
	// the answer column keeps the question card's width, the question takes
	// the rest. Measured once, the first time the card nears the screen.
	const { appearance } = useAppearance();
	const cardRef = useRef<HTMLDivElement>(null);
	const questionColRef = useRef<HTMLDivElement>(null);
	const questionTextRef = useRef<HTMLDivElement>(null);
	const detailsRef = useRef<HTMLDivElement>(null);
	const optionsRef = useRef<HTMLDivElement>(null);
	const adaptable = appearance.adaptiveQuestions && !!toolCallId && !answer.dismissed
		&& (answer.kind === "quiz" || answer.kind === "ask") && (answer.options?.length ?? 0) > 0;
	const [near, setNear] = useState(false);
	const [cardInner, setCardInner] = useState(0);
	const [rem, setRem] = useState(16);
	useEffect(() => {
		const card = cardRef.current;
		if (!adaptable || near || !card) return;
		const io = new IntersectionObserver((entries) => {
			if (entries.some((e) => e.isIntersecting)) setNear(true);
		}, { root: scrollParent(card), rootMargin: "100% 0px" });
		io.observe(card);
		return () => io.disconnect();
	}, [adaptable, near]);
	useEffect(() => {
		const card = cardRef.current;
		if (!adaptable || !near || !card) return;
		// The card's inner width (its padding included, borders not) is the
		// question card's budget in the dock: the same transcript width.
		const measure = () => {
			setCardInner(card.clientWidth);
			setRem(rootRem(card.ownerDocument));
		};
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(card);
		return () => ro.disconnect();
	}, [adaptable, near]);
	const fontKey = layoutFontKey(appearance);
	const geometry = questionCardGeometry(rem);
	const request: QuestionLayoutRequest | null = adaptable && near && cardInner > 0
		? { available: cardInner, base: geometry.base, floor: geometry.floor, key: fontKey }
		: null;
	const multiSelect = (answer.kind === "quiz" ? parseQuizInput(input)?.multiSelect : parseAskInput(input)?.multiSelect) ?? false;
	const label = questionCardLabel(answer.tool, answer.kind, answer.questionType);
	const layout = useQuestionLayout({
		cacheId: `answered|${toolCallId ?? ""}`,
		request,
		identity: toolCallId,
		live: () => {
			const card = cardRef.current;
			const question = questionColRef.current;
			const text = questionTextRef.current;
			if (!card || !question || !text) return null;
			return { root: card, question, options: optionsRef.current, observe: [text, detailsRef.current, optionsRef.current] };
		},
		parts: (live) => {
			const labels = [...(live.options?.querySelectorAll<HTMLElement>("[data-answered-option-label]") ?? [])];
			const standIn = questionCardStandIn(live.root.ownerDocument, {
				label,
				kind: answer.kind === "quiz" ? "quiz" : "ask",
				multiSelect,
				question: questionTextRef.current!,
				context: detailsRef.current,
				options: labels,
				optionLetters: answer.options?.map(({ index }) => optionLetters.get(index)),
			});
			return { root: live.root, ...standIn, media: { question: live.question, options: live.options } };
		},
	});
	const columns = layout?.kind === "columns" ? layout : null;
	const columnStyle: CSSProperties | undefined = columns
		? { gridTemplateColumns: `minmax(0, 1fr) calc(${columns.answer}px - ${ANSWER_COLUMN_INSET_CSS})`, columnGap: COLUMN_GAP_CSS }
		: undefined;

	if (answer.dismissed) {
		return (
			<div className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">
				<div className="font-medium"><QuestionPrompt text={answer.questionText} fillBlanks={answer.answerType === "fill_blanks"} /></div>
				<span>{labels.skipped}</span>
			</div>
		);
	}

	const isQuiz = answer.kind === "quiz";
	const isExplain = answer.kind === "explain";
	const richInput = answer.answerType !== undefined && answer.answerType !== "single" && answer.answerType !== "multi";
	const awaitingReview = isQuiz && ["spoken", "short_text", "formula", "code", "sketch"].includes(answer.answerType ?? "") && answer.correct === undefined;
	const selectedIdx = new Set(answer.answers.map((a) => a.index));
	const correctIdx = new Set(answer.correctIndices ?? []);
	// The question's own context rides the ORIGINAL CALL, not the answer
	// snapshot (owner, 2026-10-12): the details line — and, for ask
	// questions, option descriptions — re-render from the persisted
	// arguments, so every existing transcript shows them too. The lean
	// snapshot (what the model sees, compactAnswerForModel) is untouched;
	// any parse failure or absent input renders exactly the older card.
	const askInput = answer.kind === "ask" ? parseAskInput(input) : undefined;
	const parsedDetails = askInput?.details ?? (answer.kind === "quiz" ? parseQuizInput(input)?.details : undefined);
	const descByIndex = new Map((askInput?.options ?? []).map((o, i) => [i + 1, o.description]));

	return (
		<>
		{/* The reading channel LIFTED (owner round, 2026-10-05): thoughts
		    captured while reading are chronologically PRIOR to the question —
		    rendered as its own user-side block ABOVE the card, the unified
		    ThinkingBlock, instead of an inset inside the answer. Same muted
		    rail as before; the label is now plain "Your thinking". */}
		{(answer.readingThinking || answer.images?.readingThinking?.length) && (
			<ThinkingBlock testId="reading-thinking-block" label={labels.thinking} text={answer.readingThinking ?? ""} images={answer.images?.readingThinking} defaultOpen />
		)}
		{/* [&>*:last-child]:mb-0 (owner round, 2026-10-07): on ask cards the
		    thinking row is the last child — its my-3 stacked with the card's
		    p-4 into a 28px void below (12px above); the card's own padding is
		    the bottom rhythm when a row ends the card. */}
		<div
			ref={cardRef}
			className="rounded-xl border bg-card p-4 text-card-foreground [&>*:last-child]:mb-0"
			data-testid="answered-card"
			data-question-layout={columns ? "columns" : "stacked"}
		>
			{/* Two columns (Adapt question layout): question left; options,
			    confidence and the answer right, centered; everything else full
			    width below. Stacked, the wrappers are display: contents — the
			    card is exactly the stacked one. */}
			<div className={columns ? "grid" : "contents"} style={columnStyle}>
			<div ref={questionColRef} className={columns ? "min-w-0 [&>*:last-child]:mb-0" : "contents"}>
			<div className="mb-1 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
				{/* The tool's OWN name first (owner 2026-10-09): probe-phase
			    cards label Probe/Recall — the phase boundary visible in the
			    transcript. No `tool` on old records: kind labels as before. */}
				{answer.tool === "recall" ? labels.recall : labels[label.toLowerCase() as "probe" | "prediction" | "check" | "explain" | "question"] ?? label}
				{isQuiz &&
					(answer.dontKnow ? (
						<StatusBadge text={labels.didntKnow} />
					) : awaitingReview ? (
						<StatusBadge text={labels.awaitingReview} />
					) : answer.correct ? (
						<StatusBadge text={labels.correct} color="var(--lh-success)" />
					) : (
						<StatusBadge text={labels.incorrect} color="var(--lh-error)" />
					))}
			</div>
			<div ref={questionTextRef} className="mb-3 font-medium">
				<QuestionPrompt text={answer.questionText} fillBlanks={answer.answerType === "fill_blanks"}
					items={answer.answerType === "fill_blanks" ? assessmentItems(answer, parseQuizInput(input)) : undefined} />
			</div>
			{parsedDetails && (
				// The details line, same paint as the pending dock (owner,
				// 2026-10-12): full markdown, LaTeX included.
				<div ref={detailsRef} className="mb-3 text-sm text-muted-foreground">
					<ToolContentResponse>{parsedDetails}</ToolContentResponse>
				</div>
			)}
			</div>
			<div className={columns ? "flex min-w-0 flex-col justify-center" : "contents"}>

			{!richInput && ((answer.options?.length ?? 0) > 0 || answer.other) && (
				<div ref={optionsRef} className="flex flex-col gap-1.5 text-sm">
					{answer.options?.map((opt) => {
						const sel = selectedIdx.has(opt.index);
						const key = isQuiz && correctIdx.has(opt.index);
						const letter = optionLetters.get(opt.index);
						return (
							<div
								key={opt.index}
								className={cn(
									"flex items-center gap-2 rounded-lg border px-3 py-1.5",
									sel && key && "border-success/60 bg-success/10",
									sel && !key && isQuiz && "border-error/60 bg-error/10",
									sel && !isQuiz && "border-primary bg-accent",
									!sel && key && "border-success/40",
								)}
							>
								{letter && <span data-option-letter={letter} className="w-3 shrink-0 text-center text-xs font-medium text-muted-foreground/70">{letter}</span>}
								{isQuiz && (
									// Zapf-Dingbats-derived SVG outlines — the exact LaTeX \ding{51}/
									// \ding{55} hand-drawn shapes (owner, round 6); see ui/glyph-mark.
									<span
										aria-hidden
										data-mark={sel && key ? "check" : sel && !key ? "x" : !sel && key ? "check" : undefined}
										className={cn(
											"flex shrink-0 items-center",
											sel && key && "text-success",
											sel && !key && "text-error",
											!sel && key && "text-success",
										)}
									>
										{/* Owner round 8: a touch smaller than the text (size-4→size-3.5,
											   ≈14px vs the 16px row) while centered. */}
										{(key || sel) && <GlyphMark kind={key ? "check" : "x"} className="size-3.5" />}
									</span>
								)}
								<span data-answered-option-label="" className={cn("min-w-0", !sel && "text-muted-foreground")}>
									<ToolContentResponse>{opt.label}</ToolContentResponse>
									{descByIndex.get(opt.index) && (
										// Ask-option subtext (owner, 2026-10-12): same markdown path
										// as the pending dock — LaTeX included. Quiz options carry
										// none (owner ruling 2026-09-26); the map stays empty for them.
										<ToolContentResponse className="lh-prose block text-xs text-muted-foreground">
											{descByIndex.get(opt.index)}
										</ToolContentResponse>
									)}
								</span>
							</div>
						);
					})}
					{/* The learner's own typed option is an OPTION — same container,
					    same selected styling as its siblings, not a loose quote
					    floating outside the list. Quotes keep the learner's words. */}
					{answer.other && (
						<div
							data-testid="answered-other"
							className="flex items-center gap-2 rounded-lg border border-primary bg-accent px-3 py-1.5"
						>
							<span>“<PathText text={answer.other} />”</span>
						</div>
					)}
				</div>
			)}

			{!richInput && answer.text && <div className="lh-prose mt-2 whitespace-pre-wrap">“<PathText text={answer.text} />”</div>}
			{answer.answerType !== undefined && answer.answerType !== "single" && <AnswerResponse answer={answer} input={input} />}
			<SubmittedImages images={answer.images?.answer} />

			{/* The confidence record (owner round 6): the slider's rail, disc
			    removed — the missing handle itself says "this is a record, not a
			    control". Same paint, same ticks, same ramp, same % read-out as the
			    live dock. Quiz answers only, and only when a confidence exists:
			    "I don't know" sent none (its slider was grayed out), explain and
			    ask never had one, and records from before the feature carry no
			    field — nothing to show, nothing rendered. */}
			{isQuiz && answer.confidence != null && (
				<div className="mt-3 flex items-center gap-3" data-testid="answered-confidence">
					<ConfidenceRail value={answer.confidence} className="min-w-0 flex-1" />
					{/* Sized for "100%", shorter values centered (as on the question card). */}
					<span className="w-[4ch] shrink-0 text-center font-mono text-sm tabular-nums text-muted-foreground">
						{answer.confidence}%
					</span>
				</div>
			)}
			{answer.dontKnow && isQuiz && (
				<div className="mt-2 text-sm text-muted-foreground">{labels.answeredDontKnow}</div>
			)}
			</div>
			</div>

			{((answer.thinking ?? answer.note) || answer.images?.thinking?.length) && (
				/* The SAME unified row (owner round, 2026-10-05): the quiz answer's
				    thinking is the identical collapsible ThinkingBlock — one
				    geometry, but NO band on the card (owner round five, 2026-10-07:
				    the accent lift read too light); rail only, heights identical. */
				<ThinkingBlock
					testId="your-thinking"
					label={labels.thinking}
					text={answer.thinking ?? answer.note ?? ""}
					images={answer.images?.thinking}
					inCard
					defaultOpen={inline}
				/>
			)}

			{/* px-3→removed: card p-4 + box px-3 double-inset sat the "Why" label deeper
			    than the option box edges (owner, round 3). Sides flush with everything
			    else; py-2 stays for vertical air. */}
			{isQuiz && (answer.optionFeedback || answer.explanation) && (
				<div className="mt-2" data-testid="tucked-explanation">
					{answer.optionFeedback && (
						<ToolContentResponse className="mt-1.5 rounded-lg bg-muted p-2 text-sm" mode="static">{answer.optionFeedback}</ToolContentResponse>
					)}
					{answer.explanation && (!answer.optionFeedback || whyOpen) && (
						<div className="mt-1.5 rounded-lg bg-muted p-2 text-sm">
							<ToolContentResponse key={String(whyOpen)} mode="static"
								className={whyOpen ? undefined : "[&>*:not(:first-child)]:hidden"}>{answer.explanation}</ToolContentResponse>
						</div>
					)}
					{answer.explanation && (
						<button
							type="button"
							aria-expanded={whyOpen}
							onClick={(event) => {
								setWhyOpen((open) => !open);
								blurAfterPointerClick(event);
							}}
							className="text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
						>
							{whyOpen ? labels.hideWhy : labels.why}
						</button>
					)}
				</div>
			)}

			{/* Recall / explain reference answer tucked into the same Why disclosure
			    so it follows the default-expand setting and Ctrl+Y / ⌘Y toggle. */}
			{(isExplain || answer.tool === "recall") && typeof answer.committed === "string" && answer.committed.trim() && (
				<div className="mt-2" data-testid="tucked-answer">
					<button
						type="button"
						aria-expanded={whyOpen}
						onClick={(event) => {
							setWhyOpen((open) => !open);
							blurAfterPointerClick(event);
						}}
						className="text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
					>
						{whyOpen ? labels.hideAnswer : labels.answer}
					</button>
					{whyOpen && (
						<div className="mt-1.5 rounded-lg bg-muted p-2 text-sm text-muted-foreground">
							<span className="font-medium text-foreground">{labels.referencePrefix}</span>
							<ToolContentResponse className="inline [&>p:first-child]:inline [&>p:first-child]:m-0">{answer.committed}</ToolContentResponse>
						</div>
					)}
				</div>
			)}
		</div>
		</>
	);
}
