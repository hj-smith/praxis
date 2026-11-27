"use client";

import { ToolContentResponse } from "@/components/ai-elements/message";
import { normalizeOptions, parseQuizInput, type QuestionAnswerData } from "@/src/core";
import { FormulaPreview } from "./open";
import { useT } from "@/lib/i18n";
import { SpeechAnswerNotes } from "./spoken";

export function AnswerResponse({ answer, input }: { answer: QuestionAnswerData; input?: unknown }) {
	const t = useT();
	const response = answer.response;
	const spec = parseQuizInput(input);
	const options = normalizeOptions(spec?.options);
	const left = normalizeOptions(spec?.leftOptions);
	const right = normalizeOptions(spec?.rightOptions);
	const optionLabel = (value: string) => options.find((option) => option.value === value)?.label ?? value;
	const richInput = answer.answerType !== undefined && answer.answerType !== "single" && answer.answerType !== "multi";

	return <div className="mt-3 space-y-3 text-sm" data-testid="answer-response">
		{richInput && <div className="rounded-lg border px-3 py-2">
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
					<dt className="shrink-0 text-muted-foreground">{t("lang.answer.blank")} {blank.id}</dt><dd className="whitespace-pre-wrap">{blank.value}</dd>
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
			<ul aria-label={t("lang.answer.feedback")} className="mt-1 space-y-1 text-muted-foreground">{answer.assessment.feedback.map((feedback, index) => <li key={index}><ToolContentResponse>{feedback}</ToolContentResponse></li>)}</ul>
		</div>}
		{richInput && answer.committed && <div className="rounded-lg bg-muted px-3 py-2" data-testid="answer-reference">
			<p className="mb-1 font-medium">{t("lang.answer.reference")}</p>
			<ToolContentResponse>{answer.committed}</ToolContentResponse>
		</div>}
	</div>;
}
