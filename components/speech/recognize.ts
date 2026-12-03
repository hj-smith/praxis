import type { SpeechAnalysis, SpeechAssessment, SpeechTranscript } from "./types";
import type { SpeechAssessmentSummary } from "@/src/core";

function audioForm(audio: Blob, lang: string, context = ""): FormData {
	const form = new FormData();
	const extension = audio.type.includes("mp4") ? "mp4" : audio.type.includes("wav") ? "wav" : "webm";
	form.set("audio", audio, `recording.${extension}`);
	form.set("context", context);
	form.set("enhance", "true");
	if (lang !== "multi" && lang !== "auto") form.set("lang", lang);
	return form;
}

export async function transcribeAudio(audio: Blob, lang: string, context = ""): Promise<SpeechTranscript> {
	const response = await fetch("/api/speech/stt", { method: "POST", body: audioForm(audio, lang, context) });
	if (!response.ok) throw new Error(`STT ${response.status}`);
	return response.json();
}

export async function retryTranscript(text: string, lang: string, context: string, signal: AbortSignal) {
	const response = await fetch("/api/speech/stt", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ text, lang, context }),
		signal,
	});
	if (!response.ok) throw new Error("Speech cleanup failed");
	return response.json() as Promise<Pick<SpeechTranscript, "text" | "postprocessed">>;
}

/** Replace just the dictated suffix while it still matches what we inserted. */
export function replaceDictationTail(current: string, previous: string, revised: string): string | undefined {
	if (current === previous) return revised;
	if (current.endsWith(" " + previous)) return current.slice(0, -previous.length) + revised;
}

/** Snapshot the prompt displayed by the chat or quiz without changing the dock. */
export function visibleDictationContext(document: Document, questionClaimed: boolean): string {
	const session = document.querySelector("[data-session-surface]");
	if (!session) return "";
	if (questionClaimed) {
		const question = session.querySelector('[data-testid="question-dock"] [data-question-part]');
		if (question?.textContent?.trim()) return question.textContent.trim().slice(0, 2000);
	}
	const passages = [...session.querySelectorAll(".is-assistant .lh-source-passage")];
	const latest = passages.findLast((passage) => passage.textContent?.trim());
	if (!latest) return "";
	const source = latest.getAttribute("data-source-message-id");
	const text = source ? passages.filter((passage) => passage.getAttribute("data-source-message-id") === source)
		.map((passage) => passage.textContent?.trim()).filter(Boolean).join("\n") : latest.textContent?.trim() ?? "";
	return text.slice(-2000);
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
export async function analyzeAudio(audio: Blob, lang: string, expected?: string, context = ""): Promise<(SpeechAnalysis & { analysisFailed?: boolean }) | undefined> {
	const form = audioForm(audio, lang, context);
	if (expected?.trim()) form.set("text", expected.trim());
	const response = await fetch("/api/speech/analyze", { method: "POST", body: form });
	if (!response.ok) {
		const failure = await response.json().catch(() => null);
		if (response.status === 503 && failure?.detail === "recognition_failed") return undefined;
		throw new Error(`Analysis ${response.status}`);
	}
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
