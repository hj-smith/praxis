import { toolQuestionKind } from "./pending.ts";
import {
	normalizeOptions, normalizeQuizType, questionDisplayOptions, resolveCorrect,
	type AskToolInput, type ExplainToolInput, type QuestionData, type QuestionMode, type QuizToolInput,
} from "./question-core.ts";

/** Canonical QuestionData for one posed question call — the single derivation
 * the desktop dock and the phone channel both grade against. Quiz options are
 * deterministically shuffled (seeded by toolCallId) so position never leaks
 * correctness and every surface shows the same order. */
export function questionDataFor(toolCallId: string, toolName: string, input: { question: string; details?: string }): QuestionData {
	const kind = toolQuestionKind(toolName);
	const quizInput = kind === "quiz" ? (input as unknown as QuizToolInput) : null;
	const askInput = kind === "ask" ? (input as unknown as AskToolInput) : null;
	const explainInput = kind === "explain" ? (input as unknown as ExplainToolInput) : null;
	const richInput = quizInput?.answerType !== undefined && quizInput.answerType !== "single" && quizInput.answerType !== "multi";
	const multi = quizInput?.answerType === "multi" || ("multiSelect" in input ? (input as { multiSelect?: unknown }).multiSelect === true : false);
	const mode: QuestionMode =
		richInput ? "text" : kind === "quiz"
			? multi ? "multi-select" : "single-select"
			: askInput?.options?.length
				? multi ? "multi-select" : "single-select"
				: "text";
	const rawOptions = quizInput?.options ?? askInput?.options ?? [];
	const displayed = richInput ? { options: normalizeOptions(rawOptions) } : questionDisplayOptions(rawOptions, kind, multi, toolCallId);
	const q: QuestionData = {
		id: toolCallId,
		kind,
		// The role (owner 2026-10-03): predict questions gate by it in the
		// view (never collapsed) and the answered card tucks the explanation.
		questionType: kind === "quiz" ? normalizeQuizType((input as { type?: unknown }).type) : undefined,
		question: input.question,
		context: input.details,
		mode,
		answerType: quizInput?.answerType as QuestionData["answerType"],
		answerSpec: quizInput ?? undefined,
		...displayed,
		createdAt: new Date().toISOString(),
	};
	if (quizInput) {
		if (!richInput) {
			const resolved = resolveCorrect(quizInput.correctAnswer, q.options);
			if (resolved.error) console.error("[quiz] correctAnswer did not resolve:", resolved.error);
			q.correctIndices = resolved.indices;
		}
		q.explanation = quizInput.explanation;
	}
	// The explain commitment rides the question data (never shown before
	// answering) and snapshots into the answer at submit.
	if (explainInput) q.committedAnswer = explainInput.correctAnswer;
	return q;
}
