import type { SpeechAnalysis, SpeechAssessment, SpeechTranscript } from "./types";
import type { SpeechAssessmentSummary } from "@/src/core";

function audioForm(audio: Blob, lang: string, context = ""): FormData {
	const form = new FormData();
	const extension = audio.type.includes("mp4") ? "mp4" : audio.type.includes("wav") ? "wav" : "webm";
	form.set("audio", audio, `recording.${extension}`);
	form.set("context", context);
	form.set("enhance", "true");
	if (lang !== "multi") form.set("lang", lang);
	return form;
}

export async function transcribeAudio(audio: Blob, lang: string, context = ""): Promise<SpeechTranscript> {
	const response = await fetch("/api/speech/stt", { method: "POST", body: audioForm(audio, lang, context) });
	if (!response.ok) throw new Error(`STT ${response.status}`);
	return response.json();
}

export async function assessAudio(audio: Blob, expected: string, lang: string): Promise<SpeechAssessment> {
	const form = audioForm(audio, lang);
	form.set("text", expected);
	const response = await fetch("/api/speech/assess", { method: "POST", body: form });
	if (!response.ok) throw new Error(`Assessment ${response.status}`);
	return response.json();
}

export function assessmentSummary(assessment: SpeechAssessment): SpeechAssessmentSummary {
	return {
		textAgreement: assessment.textAgreement,
		weakWords: [...assessment.words].sort((a, b) => a.score - b.score).slice(0, 5)
			.map(({ w, score }) => ({ word: w, score })),
		...(assessment.pitch.similarity == null ? {} : { pitchSimilarity: assessment.pitch.similarity }),
		scoringMode: assessment.scoringMode,
	};
}

/** One pass: transcript plus pronunciation, clarity, fluency and intonation. */
export async function analyzeAudio(audio: Blob, lang: string, expected?: string, context = ""): Promise<SpeechAnalysis> {
	const form = audioForm(audio, lang, context);
	if (expected?.trim()) form.set("text", expected.trim());
	const response = await fetch("/api/speech/analyze", { method: "POST", body: form });
	if (!response.ok) throw new Error(`Analysis ${response.status}`);
	return response.json();
}

/** What the teacher receives: the analysis without per-frame data. */
export function analysisSummary(analysis: SpeechAnalysis): SpeechAssessmentSummary {
	const pron = analysis.pronunciation;
	const intonation = analysis.intonation;
	const recording = analysis.loudness && (analysis.loudness.quiet || analysis.loudness.clipped)
		? { ...(analysis.loudness.quiet ? { quiet: true } : {}), ...(analysis.loudness.clipped ? { clipped: true } : {}) } : undefined;
	return {
		reference: analysis.reference,
		scoringMode: analysis.scoringMode,
		...(analysis.textAgreement !== undefined ? { textAgreement: analysis.textAgreement } : {}),
		...(analysis.missedWords?.length ? { missedWords: analysis.missedWords } : {}),
		...(pron?.weakWords.length ? { weakWords: pron.weakWords.map(({ w, score, sounds }) => ({ word: w, score, sounds })) } : {}),
		...(pron?.patterns.length ? { patterns: pron.patterns.map(({ phone, heardAs, weak, uses, examples }) => ({ phone, ...(heardAs ? { heardAs } : {}), weak, uses, examples })) } : {}),
		...(analysis.clarity?.unclearWords.length ? { unclearWords: analysis.clarity.unclearWords.map(({ w }) => w) } : {}),
		...(intonation?.similarity != null ? { pitchSimilarity: intonation.similarity } : {}),
		...(intonation?.rangeSemitones !== undefined ? { intonation: { rangeSemitones: intonation.rangeSemitones, flat: Boolean(intonation.flat) } } : {}),
		...(analysis.fluency ? { fluency: analysis.fluency } : {}),
		...(recording ? { recording } : {}),
	};
}
