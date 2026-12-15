"use client";

import { ToolContentResponse } from "@/components/ai-elements/message";
import { CheckIcon } from "lucide-react";
import { normalizeOptions, parseQuizInput, type QuestionAnswerData } from "@/src/core";
import { FormulaPreview } from "./open";
import { useT } from "@/lib/i18n";
import { SpeechAnswerNotes } from "./spoken";
import { assessmentDisplay } from "./assessment-items";

export function AnswerResponse({ answer, input }: { answer: QuestionAnswerData; input?: unknown }) {
	const t = useT();
	const response = answer.response;
	const spec = parseQuizInput(input);
	const options = normalizeOptions(spec?.options);
	const left = normalizeOptions(spec?.leftOptions);
	const right = normalizeOptions(spec?.rightOptions);
	const optionLabel = (value: string) => options.find((option) => option.value === value)?.label ?? value;
	const richInput = answer.answerType !== undefined && answer.answerType !== "single" && answer.answerType !== "multi";
	const { items, unparsedFeedback } = assessmentDisplay(answer, spec);
	const itemLabel = (item: NonNullable<typeof items>[number]) => answer.answerType === "fill_blanks" ? t("lang.answer.blankNumber", { number: item.id })
		: answer.answerType === "ordering" ? t("lang.answer.positionNumber", { number: item.id }) : item.label;
	const itemCopy = answer.answerType === "ordering" ? "lang.answer.itemOrdered" : answer.answerType === "matching" ? "lang.answer.itemMatched" : "lang.answer.itemFilled";
	const showReference = Boolean(items?.length || answer.committed);
	const oldTolerance = /\(tolerance ±([^)]*)\)$/.exec(answer.committed ?? "")?.[1];
	const tolerance = answer.assessment?.tolerance ?? oldTolerance;
	const picked = new Set(answer.answers.map((choice) => choice.index));
	const expected = new Set(answer.correctIndices);
	const selectionNotes = answer.options?.flatMap(({ index, label }) => picked.has(index) && !expected.has(index)
		? [t("lang.answer.selectionIncorrect", { answer: label })]
		: expected.has(index) && !picked.has(index) ? [t("lang.answer.selectionMissing", { answer: label })] : []) ?? [];

	return <div className="mt-3 space-y-3 text-sm" data-testid="answer-response">
		{richInput && !items?.length && <div className="rounded-lg border px-3 py-2">
			<p className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
				{answer.answerType === "spoken"
					? t(answer.spoken?.via === "speech" ? "lang.answer.heard" : "lang.answer.typed") : t("lang.answer.yourAnswer")}
			</p>
			{answer.dontKnow ? <p className="text-muted-foreground">{t("lang.answer.unanswered")}</p> : <>
				{answer.answerType === "spoken" && answer.spoken && <p data-testid="answered-spoken"
					className="whitespace-pre-wrap break-words text-base leading-relaxed">{answer.spoken.transcript}</p>}
				{answer.answerType === "numeric" && <p className="whitespace-pre-wrap tabular-nums">{response?.numericValue} {response?.unit}</p>}
				{answer.answerType === "ordering" && <ol className="list-decimal space-y-1 pl-5">{response?.orderedValues?.map((value) => <li key={value}><ToolContentResponse>{optionLabel(value)}</ToolContentResponse></li>)}</ol>}
				{answer.answerType === "matching" && <dl className="space-y-2">{response?.matches?.map((pair) => <div key={pair.left} className="grid grid-cols-2 gap-3">
					<dt><ToolContentResponse>{left.find((option) => option.value === pair.left)?.label ?? pair.left}</ToolContentResponse></dt>
					<dd><ToolContentResponse>{right.find((option) => option.value === pair.right)?.label ?? pair.right}</ToolContentResponse></dd>
				</div>)}</dl>}
				{answer.answerType === "fill_blanks" && <dl className="space-y-2">{response?.blanks?.map((blank) => <div key={blank.id} className="flex gap-3">
					<dt className="shrink-0 text-muted-foreground">{t("lang.answer.blankNumber", { number: blank.id })}</dt><dd><ToolContentResponse>{blank.value}</ToolContentResponse></dd>
				</div>)}</dl>}
				{answer.answerType === "code" && <pre className="overflow-x-auto whitespace-pre rounded-lg bg-muted p-3"><code>{response?.text ?? answer.text}</code></pre>}
				{answer.answerType === "short_text" && <ToolContentResponse>{response?.text ?? answer.text ?? ""}</ToolContentResponse>}
				{answer.answerType === "formula" && <FormulaPreview text={response?.text ?? answer.text ?? ""} />}
				{answer.answerType === "sketch" && response?.sketch && <img src={`data:${response.sketch.mimeType};base64,${response.sketch.data}`} width={response.sketch.width} height={response.sketch.height} alt={t("lang.answer.sketch")} className="h-auto max-w-full rounded-lg border" />}
			</>}
		</div>}
		{answer.answerType === "spoken" && answer.spoken && <SpeechAnswerNotes answer={answer.spoken} />}
		{answer.assessment && <div className="rounded-lg bg-muted px-3 py-2" data-testid="answer-assessment">
			<p className="font-medium">{t("lang.answer.score")}: {answer.assessment.score} / {answer.assessment.maxScore}</p>
			<ul aria-label={t("lang.answer.feedback")} className="mt-1 space-y-1 text-muted-foreground">
				{items?.length ? <>
					{items.map((item) => {
						const label = itemLabel(item);
						const actual = item.actual ?? t("lang.answer.unanswered");
						const text = label ? t(itemCopy, { label, answer: actual }) : `${t("lang.answer.yourAnswer")} · ${actual}`;
						const result = item.correct ? text : `${text} · ${t("lang.answer.itemReference", { answer: item.expected[0] ?? "" })}`;
						return <li key={item.id} className="space-y-0.5">
							<div className="flex items-baseline gap-2 [&_.lh-prose]:w-auto">
								<ToolContentResponse>{result}</ToolContentResponse>
								{item.correct && <><CheckIcon aria-hidden className="size-4 shrink-0 self-center text-success" /><span className="sr-only">{t("lang.answer.itemCorrect")}</span></>}
							</div>
							{item.reasons?.map((reason, idx) => <div key={idx} className="text-xs"><ToolContentResponse>{reason}</ToolContentResponse></div>)}
						</li>;
					})}
					{unparsedFeedback.map((line, index) => <li key={`raw-${index}`}><ToolContentResponse>{line}</ToolContentResponse></li>)}
				</> : answer.answerType === "multi" && selectionNotes.length > 0
					? selectionNotes.map((note, index) => <li key={index}><ToolContentResponse>{note}</ToolContentResponse></li>)
					: answer.assessment.feedback.map((feedback, index) => <li key={index}><ToolContentResponse>{feedback}</ToolContentResponse></li>)}
			</ul>
		</div>}
		{richInput && showReference && <div className="rounded-lg bg-muted px-3 py-2" data-testid="answer-reference">
			<p className="mb-1 font-medium">{t("lang.answer.reference")}</p>
			{items?.length ? <>
				<ul className={answer.answerType === "fill_blanks" ? "flex flex-wrap gap-x-5 gap-y-1" : "space-y-1"}>
					{items.map((item) => <li key={item.id}><ToolContentResponse>{[itemLabel(item), item.expected[0]].filter(Boolean).join(" · ")}</ToolContentResponse></li>)}
				</ul>
				{items.some((item) => item.expected.length > 1) && <details className="mt-2">
					<summary className="cursor-pointer text-muted-foreground">{t("lang.answer.alsoAccepted")}</summary>
					<ul className="mt-1 space-y-1">
						{items.filter((item) => item.expected.length > 1).map((item) => <li key={item.id} className="flex flex-wrap items-baseline gap-x-2 [&_.lh-prose]:w-auto">
							<span>{itemLabel(item)}</span>
							{item.expected.slice(1).map((value, index) => <div key={index}><ToolContentResponse>{value}</ToolContentResponse></div>)}
						</li>)}
					</ul>
				</details>}
				{answer.answerType === "numeric" && tolerance !== undefined && <p className="mt-1 text-muted-foreground">{t("lang.answer.tolerance", { value: tolerance })}</p>}
			</> : answer.answerType === "fill_blanks" ? <ToolContentResponse>{answer.committed?.replace(/\{\{([^{}]+)\}\}/g, (_, number) => t("lang.answer.blankNumber", { number }))}</ToolContentResponse>
				: answer.answerType === "code" && answer.committed && !answer.committed.includes("```") ? <pre className="overflow-x-auto whitespace-pre"><code>{answer.committed}</code></pre>
					: <ToolContentResponse>{answer.committed}</ToolContentResponse>}
		</div>}
	</div>;
}
