import type { SpeechAssessmentSummary, SpokenAnswer } from "./contracts/language.ts";

/** Acoustic observations are evidence to investigate, never a learner grade. */
export function acousticNotesText(assessment: SpeechAssessmentSummary): string {
	if (assessment.scoringMode === "direct-audio") {
		const { verbatimTranscript, chineseTerms, observations, recast, shadowPractice } = assessment;
		return [
			"Direct listening feedback: " + JSON.stringify({ verbatimTranscript, chineseTerms, observations, recast, shadowPractice }),
			"Respond to the learner's meaning first, then reinforce one useful point from the feedback or shadowing. Use the listening observations without judging pronunciation again from scratch or inventing numeric scores.",
		].join("\n");
	}
	const lines = ["Acoustic hints (UNCALIBRATED; hints only, NOT a score or grade): " + JSON.stringify(assessment)];
	if (assessment.reference === "transcript") {
		lines.push("No reference sentence: each word's sounds were compared with the word the recogniser heard (weakWords/patterns: expected→heard phones). Words the recogniser was unsure of are listed as unclearWords instead and were not judged.");
	}
	if (assessment.patterns?.length) lines.push("patterns = the same sound weak repeatedly; these matter more than single words.");
	if (assessment.fluency) {
		lines.push("fluency: rate over the speaking span; articulation rate excludes pauses ≥0.25 s; longPauses are ≥0.7 s (mid-sentence ones suggest searching for words); fillers and repeats as heard.");
	}
	if (assessment.recording?.quiet || assessment.recording?.clipped) lines.push("The recording level was poor, so all acoustic hints are weaker evidence.");
	return lines.join("\n");
}

export function spokenAnswerText(answer: SpokenAnswer, expected?: string): string {
	const lines = [
		answer.via === "speech"
			? "Channel: speech. Speech-recognition transcript (may contain recognition errors):"
			: "Channel: typed. Learner's typed words (no pronunciation evidence):",
		answer.transcript,
	];
	if (expected !== undefined) lines.push(`Reference utterance: ${expected}`);
	if (answer.assessment !== undefined) lines.push(acousticNotesText(answer.assessment));
	return lines.join("\n");
}
