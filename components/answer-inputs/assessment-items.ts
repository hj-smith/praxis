import { normalizeOptions, type AnswerAssessmentItem, type QuestionAnswerData, type QuizAnswerSpec } from "@/src/core";

export type AssessmentDisplay = {
	items?: AnswerAssessmentItem[];
	unparsedFeedback: string[];
};

function numericReasonsFromFeedback(feedback: readonly string[]): string[] {
	const reasons: string[] = [];
	for (const line of feedback) {
		const dev = /Absolute deviation:[\s\S]*$/.exec(line);
		if (dev) reasons.push(dev[0]);
		else if (line.trim()) reasons.push(line);
	}
	return reasons;
}

/** Old lessons may have the result text but no original tool input.
 *  Preserves parsed items and surfaces any unparsed lines rather than hiding feedback behind empty arrays. */
export function assessmentDisplay(answer: QuestionAnswerData, spec?: QuizAnswerSpec): AssessmentDisplay {
	const assessment = answer.assessment;
	if (!assessment) return { items: undefined, unparsedFeedback: [] };
	if (assessment.items) {
		if (assessment.items.length === 0) return { items: undefined, unparsedFeedback: [...assessment.feedback] };
		if (answer.answerType === "numeric") {
			const items = assessment.items.map((item) => item.reasons?.length
				? item
				: { ...item, reasons: numericReasonsFromFeedback(assessment.feedback) });
			return { items, unparsedFeedback: [] };
		}
		return { items: assessment.items, unparsedFeedback: [] };
	}
	const { feedback, score, maxScore } = assessment;
	const response = answer.response;
	const actualValue = (value: string) => value === "unanswered" ? undefined : value;
	switch (answer.answerType) {
		case "fill_blanks": {
			if (spec?.blanks) {
				const items = spec.blanks.map(({ id, answers }) => {
					const actual = response?.blanks?.find((blank) => blank.id === id)?.value;
					return { id, actual, expected: answers, correct: actual !== undefined && answers.some((choice) => choice.trim().toLowerCase() === actual.trim().toLowerCase()) };
				});
				return { items: items.length ? items : undefined, unparsedFeedback: items.length ? [] : [...feedback] };
			}
			const parsed: AnswerAssessmentItem[] = [];
			const unparsed: string[] = [];
			for (const line of feedback) {
				const match = /^Blank \{\{(.+?)\}\}: learner "([\s\S]*?)"; expected "([\s\S]*)"\.( Incorrect blank\.)?$/.exec(line);
				if (match) parsed.push({ id: match[1]!, actual: actualValue(match[2]!), expected: match[3]!.split('" or "'), correct: !match[4] });
				else if (line.trim()) unparsed.push(line);
			}
			return { items: parsed.length ? parsed : undefined, unparsedFeedback: unparsed };
		}
		case "matching": {
			if (spec?.matchingPairs) {
				const left = normalizeOptions(spec.leftOptions);
				const right = normalizeOptions(spec.rightOptions);
				const items = spec.matchingPairs.map((pair) => {
					const actual = response?.matches?.find((choice) => choice.left === pair.left)?.right;
					return { id: pair.left, label: left.find((o) => o.value === pair.left)?.label ?? pair.left, actual: right.find((o) => o.value === actual)?.label ?? actual, expected: [right.find((o) => o.value === pair.right)?.label ?? pair.right], correct: actual === pair.right };
				});
				return { items: items.length ? items : undefined, unparsedFeedback: items.length ? [] : [...feedback] };
			}
			const parsed: AnswerAssessmentItem[] = [];
			const unparsed: string[] = [];
			feedback.forEach((line, index) => {
				const match = /^([\s\S]+): learner "([\s\S]*?)"; expected "([\s\S]*)"\.( Incorrect match\.)?$/.exec(line);
				if (match) parsed.push({ id: String(index), label: match[1], actual: actualValue(match[2]!), expected: [match[3]!], correct: !match[4] });
				else if (line.trim()) unparsed.push(line);
			});
			return { items: parsed.length ? parsed : undefined, unparsedFeedback: unparsed };
		}
		case "ordering": {
			const options = normalizeOptions(spec?.options);
			const optionLabel = (value: string) => options.find((o) => o.value === value)?.label ?? value;
			if (spec?.correctOrder) {
				const items = spec.correctOrder.map((expected, index) => {
					const actual = response?.orderedValues?.[index];
					return { id: String(index + 1), actual: actual === undefined ? undefined : optionLabel(actual), expected: [optionLabel(expected)], correct: actual === expected };
				});
				return { items: items.length ? items : undefined, unparsedFeedback: items.length ? [] : [...feedback] };
			}
			const summary = /^\d+ misplaced of \d+\. Learner: ([\s\S]+); expected: /.exec(feedback[0] ?? "");
			if (!summary || !answer.committed) return { items: undefined, unparsedFeedback: [...feedback] };
			const actual = summary[1] !== "unanswered" ? summary[1]?.split(" → ") : [];
			const items = answer.committed.split(" → ").map((value, index) => ({ id: String(index + 1), actual: actual?.[index], expected: [value], correct: actual?.[index] === value }));
			return { items: items.length ? items : undefined, unparsedFeedback: [] };
		}
		case "numeric": {
			const match = /^Learner: (.*?); expected: (.*?)\. Absolute deviation:/.exec(feedback[0] ?? "");
			if (!match) return { items: undefined, unparsedFeedback: [...feedback] };
			return {
				items: [{ id: "numeric", actual: actualValue(match[1]!), expected: [match[2]!], correct: score === maxScore, reasons: numericReasonsFromFeedback(feedback) }],
				unparsedFeedback: [],
			};
		}
		default:
			return { items: undefined, unparsedFeedback: [...feedback] };
	}
}

export function assessmentItems(answer: QuestionAnswerData, spec?: QuizAnswerSpec): AnswerAssessmentItem[] | undefined {
	return assessmentDisplay(answer, spec).items;
}
