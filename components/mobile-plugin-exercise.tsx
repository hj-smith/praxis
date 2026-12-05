"use client";

import { useRef, useState } from "react";
import { activeProblemOccurrenceOf, activeProblemOf, pendingPluginQuestionOf, pluginQuestionOccurrenceKey,
	readPluginProblemSubmission, readPluginQuestionAnswer, type ChatInput } from "@/src/core";
import { useI18n, useT } from "@/lib/i18n";
import { PluginProblemDock } from "./plugin-problem-dock";
import { PluginProblemSubmitted } from "./plugin-problem-submitted";
import { PluginQuestionDock } from "./plugin-question-dock";
import { PluginQuestionPart } from "./plugin-question-part";
import type { PluginProblemDraft, PluginQuestionDraft } from "./session-core";
import type { MobilePluginSession } from "@/src/server";

export type ExerciseCommand = Extract<ChatInput, { type: "plugin-question-answer" | "plugin-problem-submission" }> | {
	type: "dismiss-plugin-question";
	questionId: NonNullable<ReturnType<typeof pendingPluginQuestionOf>>["questionId"];
	occurrence: NonNullable<ReturnType<typeof pendingPluginQuestionOf>>["occurrence"];
};

function exerciseParts(session: MobilePluginSession) {
	const parts = session.transcript.flatMap(message => message.parts);
	const answered = parts.findLast(part => part.pluginQuestion?.status === "posed" && Boolean(readPluginQuestionAnswer(part.output, part.pluginQuestion.snapshot)));
	const submission = parts.findLast(part => part.type === "data-plugin-problem-submission");
	const submissionId = readPluginProblemSubmission(submission?.data)?.problemId;
	const pose = submissionId ? parts.findLast(part => part.pluginProblem?.problemId === submissionId)?.pluginProblem : undefined;
	return { answered, submission, pose };
}

export function hasMobilePluginExercise(session: MobilePluginSession): boolean {
	return Boolean(session.question || session.problem || exerciseParts(session).answered || exerciseParts(session).submission);
}

export function MobilePluginExercise({ session, send }: { session: MobilePluginSession; send(input: ExerciseCommand): Promise<boolean> }) {
	const t = useT();
	const { locale } = useI18n();
	const [questionDrafts] = useState(() => new Map<string, PluginQuestionDraft>());
	const [problemDrafts] = useState(() => new Map<string, PluginProblemDraft>());
	const [revealed, setRevealed] = useState<string>();
	const readingRef = useRef<HTMLDivElement>(null);
	const pending = pendingPluginQuestionOf(session.messages);
	const practice = activeProblemOf(session.messages)?.pluginProblem;
	const occurrence = activeProblemOccurrenceOf(session.messages);
	const { answered, submission, pose } = exerciseParts(session);
	const questionKey = pending && pluginQuestionOccurrenceKey(pending.occurrence);
	const problemKey = occurrence && pluginQuestionOccurrenceKey(occurrence);
	if (questionKey && !questionDrafts.has(questionKey)) questionDrafts.set(questionKey, { answer: { status: "empty" }, thinking: "", readingThinking: "" });
	if (problemKey && !problemDrafts.has(problemKey)) problemDrafts.set(problemKey, { submission: { status: "empty" }, thinking: "" });
	const draft = questionKey ? questionDrafts.get(questionKey) : undefined;
	const submit = (input: ChatInput) => input.type === "plugin-question-answer" || input.type === "plugin-problem-submission" ? send(input) : Promise.resolve(false);
	const reading = pending?.variant === "teach" && pending.input.type === "check" && revealed !== questionKey;
	return <div className="min-w-0 space-y-4" data-testid="mobile-plugin-exercise">
		{pending && draft && (reading ? <div className="space-y-3 px-3 py-2" ref={readingRef}>
			<label className="block" htmlFor="mobile-plugin-reading">{t("upstream.pluginQuestionThinking")}</label>
			<textarea id="mobile-plugin-reading" className="lh-field min-h-24 w-full" defaultValue={draft.readingThinking} onChange={event => { draft.readingThinking = event.currentTarget.value; }} />
			<button type="button" className="lh-button" onClick={() => setRevealed(questionKey)}>{locale === "zh-CN" ? "查看题目" : "Reveal question"}</button>
		</div> : <PluginQuestionDock key={questionKey} snapshot={pending} chatId={session.sessionId} draft={draft} expanded reveal={false} onExpand={() => {}}
			ready={!session.busy} available={session.question?.status === "available"} reconciliation="ready" readingRef={readingRef} onMicAvailable={ignoreMic}
			send={submit} dismiss={async () => { await send({ type: "dismiss-plugin-question", questionId: pending.questionId, occurrence: pending.occurrence }); }} />)}
		{practice && occurrence && problemKey && <PluginProblemDock key={problemKey} snapshot={practice} occurrence={occurrence} chatId={session.sessionId}
			draft={problemDrafts.get(problemKey)!} expanded onExpand={() => {}} ready={!session.busy} available={session.problem?.status === "available"}
			reconciliation="ready" send={submit} />}
		{answered && <PluginQuestionPart part={answered} chatId={session.sessionId} />}
		{submission && <PluginProblemSubmitted data={submission.data} snapshot={pose} chatId={session.sessionId} />}
	</div>;
}

function ignoreMic() {}
