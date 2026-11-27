"use client";
import { useT } from "@/lib/i18n";

import { renderToString } from "katex";
import type { AnswerRequest, QuizToolInput } from "@/src/core";
import { Textarea } from "@/components/ui/textarea";
import { SketchAnswerInput } from "./sketch";

export interface OpenAnswerInputProps {
	input: QuizToolInput;
	value: AnswerRequest;
	onChange: (value: AnswerRequest) => void;
	disabled?: boolean;
	idPrefix: string;
}



function formulaSource(text: string): string {
	return text.trim().replace(/^(?:\$\$([\s\S]*)\$\$|\$([\s\S]*)\$|\\\[([\s\S]*)\\\]|\\\(([\s\S]*)\\\))$/, (_, display, inline, brackets, parens) => display ?? inline ?? brackets ?? parens);
}

export function FormulaPreview({ text }: { text: string }) {
 const t = useT();
 const labels = { shortText: t("answerInput.shortText"), shortTextPlaceholder: t("answerInput.shortTextPlaceholder"), formula: t("answerInput.formula"), formulaPlaceholder: t("answerInput.formulaPlaceholder"), formulaHint: t("answerInput.formulaHint"), preview: t("answerInput.preview"), emptyPreview: t("answerInput.emptyPreview"), code: t("answerInput.code"), codePlaceholder: t("answerInput.codePlaceholder"), language: t("answerInput.language"), plainText: t("answerInput.plainText") };
	return <div role="region" aria-label={labels.preview} aria-live="polite" className="min-h-16 overflow-x-auto rounded-md border bg-muted/30 p-3 text-sm">
		{text.trim() ? <div dangerouslySetInnerHTML={{ __html: renderToString(formulaSource(text), { displayMode: true, throwOnError: false, trust: false, strict: "ignore" }) }} /> : <span className="text-muted-foreground">{labels.emptyPreview}</span>}
	</div>;
}

export function OpenAnswerInput({ input, value, onChange, disabled, idPrefix }: OpenAnswerInputProps) {
 const t = useT();
 const labels = { shortText: t("answerInput.shortText"), shortTextPlaceholder: t("answerInput.shortTextPlaceholder"), formula: t("answerInput.formula"), formulaPlaceholder: t("answerInput.formulaPlaceholder"), formulaHint: t("answerInput.formulaHint"), preview: t("answerInput.preview"), emptyPreview: t("answerInput.emptyPreview"), code: t("answerInput.code"), codePlaceholder: t("answerInput.codePlaceholder"), language: t("answerInput.language"), plainText: t("answerInput.plainText") };
	if (input.answerType === "sketch") {
		return <SketchAnswerInput key={idPrefix} input={input} value={value} onChange={onChange} disabled={disabled} idPrefix={idPrefix} />;
	}
	const formula = input.answerType === "formula";
	const code = input.answerType === "code";
	const text = value.text ?? "";
	const fieldId = `${idPrefix}-answer`;
	return (
		<div className="space-y-2" data-answer-type={input.answerType}>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<label htmlFor={fieldId} className="text-sm font-medium">
					{formula ? labels.formula : code ? labels.code : labels.shortText}
				</label>
				{code && <span className="text-xs text-muted-foreground">{labels.language}: {input.language ?? labels.plainText}</span>}
			</div>
			<Textarea
				id={fieldId}
				value={text}
				onChange={(event) => onChange({ ...value, text: event.target.value })}
				disabled={disabled}
				rows={code ? 8 : 3}
				className={code || formula ? "min-h-24 resize-y font-mono field-sizing-fixed" : "min-h-24 resize-y field-sizing-fixed"}
				style={code ? { tabSize: 4, whiteSpace: "pre", overflowWrap: "normal" } : undefined}
				wrap={code ? "off" : "soft"}
				spellCheck={!code && !formula}
				autoCapitalize={code || formula ? "off" : "sentences"}
				autoCorrect={code || formula ? "off" : "on"}
				placeholder={formula ? labels.formulaPlaceholder : code ? labels.codePlaceholder : labels.shortTextPlaceholder}
				aria-describedby={formula ? `${idPrefix}-formula-hint` : undefined}
			/>
			{formula && <>
				<p id={`${idPrefix}-formula-hint`} className="text-xs text-muted-foreground">{labels.formulaHint}</p>
				<FormulaPreview text={text} />
			</>}
		</div>
	);
}
