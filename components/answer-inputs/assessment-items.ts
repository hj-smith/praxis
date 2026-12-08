import { normalizeOptions, type AnswerAssessmentItem, type QuestionAnswerData, type QuizAnswerSpec } from "@/src/core";

/** Old lessons may have the result text but no original tool input. */
export function assessmentItems(answer: QuestionAnswerData, spec?: QuizAnswerSpec): AnswerAssessmentItem[] | undefined {
	const assessment = answer.assessment;
	if (!assessment || assessment.items) return assessment?.items;
	const { feedback, score, maxScore } = assessment;
	const response = answer.response;
	const actualValue = (value: string) => value === "unanswered" ? undefined : value;
	switch (answer.answerType) {
		case "fill_blanks":
			if (spec?.blanks) return spec.blanks.map(({ id, answers }) => {
				const actual = response?.blanks?.find((blank) => blank.id === id)?.value;
				return { id, actual, expected: answers, correct: actual !== undefined && answers.some((choice) => choice.trim().toLowerCase() === actual.trim().toLowerCase()) };
			});
			return feedback.flatMap((line) => {
				const match = /^Blank \{\{(.+?)\}\}: learner "([\s\S]*?)"; expected "([\s\S]*)"\.( Incorrect blank\.)?$/.exec(line);
				return match ? [{ id: match[1]!, actual: actualValue(match[2]!), expected: match[3]!.split('" or "'), correct: !match[4] }] : [];
			});
		case "matching":
			if (spec?.matchingPairs) {
				const left = normalizeOptions(spec.leftOptions);
				const right = normalizeOptions(spec.rightOptions);
				return spec.matchingPairs.map((pair) => {
					const actual = response?.matches?.find((choice) => choice.left === pair.left)?.right;
					return { id: pair.left, label: left.find((o) => o.value === pair.left)?.label ?? pair.left, actual: right.find((o) => o.value === actual)?.label ?? actual, expected: [right.find((o) => o.value === pair.right)?.label ?? pair.right], correct: actual === pair.right };
				});
			}
			return feedback.flatMap((line, index) => {
				const match = /^([\s\S]+): learner "([\s\S]*?)"; expected "([\s\S]*)"\.( Incorrect match\.)?$/.exec(line);
				return match ? [{ id: String(index), label: match[1], actual: actualValue(match[2]!), expected: [match[3]!], correct: !match[4] }] : [];
			});
		case "ordering": {
			const options = normalizeOptions(spec?.options);
			const optionLabel = (value: string) => options.find((o) => o.value === value)?.label ?? value;
			if (spec?.correctOrder) return spec.correctOrder.map((expected, index) => {
				const actual = response?.orderedValues?.[index];
				return { id: String(index + 1), actual: actual === undefined ? undefined : optionLabel(actual), expected: [optionLabel(expected)], correct: actual === expected };
			});
			const summary = /^\d+ misplaced of \d+\. Learner: ([\s\S]+); expected: /.exec(feedback[0] ?? "");
			const actual = summary && summary[1] !== "unanswered" ? summary[1]?.split(" → ") : [];
			return answer.committed?.split(" → ").map((value, index) => ({ id: String(index + 1), actual: actual?.[index], expected: [value], correct: actual?.[index] === value })) ?? [];
		}
		case "numeric": {
			const match = /^Learner: (.*?); expected: (.*?)\. Absolute deviation:/.exec(feedback[0] ?? "");
			return match ? [{ id: "numeric", actual: actualValue(match[1]!), expected: [match[2]!], correct: score === maxScore }] : undefined;
		}
		default:
			return undefined;
	}
}
