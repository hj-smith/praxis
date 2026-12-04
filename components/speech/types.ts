import type { DirectSpeechFeedback, SpeechScoringMode } from "@/src/core";

export interface SpeechOptions {
	lang?: string;
	voice?: string;
	voiceDesign?: string;
	speed?: number;
	engine?: "auto" | "voxcpm2" | "kokoro" | "edge";
}

export interface SpeechPlaybackResult {
	engine: string;
	cache: string | null;
	fallback: boolean;
}

export interface SpeechVoice {
	id: string;
	engine: string;
	lang: string[];
	description: string;
	/** The learner's own voices (designed or cloned), stored by the speech service. */
	custom?: boolean;
	name?: string;
	kind?: "design" | "clone";
}

export interface SpeechTranscript {
	rawText?: string;
	postprocessed?: boolean;
	engine?: string;
	text: string;
	lang: string;
	words: { w: string; start: number; end: number; prob: number | null }[];
	durationMs: number;
}

export type PitchPoint = readonly [time: number, hz: number | null];

export interface SpeechPitch {
	learner: readonly PitchPoint[];
	reference: readonly PitchPoint[];
	similarity?: number | null;
}

export interface SpeechAssessment {
	transcript: string;
	/** Combined practice score; text-confidence-only is not pronunciation accuracy. */
	overall: number;
	scoringMode: SpeechScoringMode;
	/** Uncalibrated acoustic GOP aggregate, null when acoustic scoring is unavailable. */
	pronunciationScore: number | null;
	textAgreement: number;
	words: { w: string; score: number; phones: { p: string; expected: string; score: number }[] }[];
	pitch: SpeechPitch;
	notes: string[];
}

/** /api/speech/analyze: one pass over a spoken answer (see lh-speech service/analysis.py). */
export interface SpeechAnalysis extends DirectSpeechFeedback {
	rawText?: string;
	postprocessed?: boolean;
	engine?: string;
	transcript: string;
	lang: string;
	durationMs?: number;
	reference: "expected" | "transcript";
	scoringMode: SpeechScoringMode;
	words: { w: string; start: number; end: number; prob: number | null; score: number | null; phones: { p: string; expected: string; score: number }[] }[];
	textAgreement?: number;
	missedWords?: string[];
	pronunciation: {
		score: number;
		ratedWords: number;
		weakWords: { w: string; score: number; sounds: string[] }[];
		patterns: { phone: string; heardAs: string | null; weak: number; uses: number; meanScore: number; examples: string[] }[];
	} | null;
	clarity?: { meanConfidence: number; unclearWords: { w: string; prob: number | null }[] };
	fluency?: import("@/src/core").SpeechFluency | null;
	intonation?: { rangeSemitones?: number; variability?: number; flat?: boolean; medianHz?: number; similarity?: number | null;
		learner: readonly PitchPoint[]; reference: readonly PitchPoint[]; note?: string };
	loudness?: { spreadDb: number; peakDbfs: number; quiet: boolean; clipped: boolean } | null;
	notes: string[];
}
