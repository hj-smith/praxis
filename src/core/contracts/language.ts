/**
 * Shared language-session contract.
 *
 * A Praxis language session is a teaching or practice session that
 * carries a LanguageContext; the same prober → teacher → practitioner
 * agents run it under additional language doctrine
 * (src/agent/prompts/language/), and voice is added to the surfaces that
 * already exist. This file is the one place the engine and the UI agree on
 * the shapes involved. Browser-safe: types and pure functions only.
 *
 * Four additions, nothing else:
 *  1. LanguageContext on the chat record.
 *  2. `say` / `listen` fenced blocks in any agent-authored markdown.
 *  3. The `spoken` answer type on quiz / probe questions.
 *  4. Problem mode `scene`: a multi-character role-play as a practice problem.
 */

// ─── 1. Session context ──────────────────────────────────────────────────────

/** BCP-47 tags ("zh-CN", "es", "ja", "en"). `target` is the language being
 *  learned; `native` is the language explanations are given in — the
 *  learner chooses it, it is not inferred from the interface locale. */
export interface LanguageContext {
	target: string;
	native: string;
}

export function isLanguageContext(value: unknown): value is LanguageContext {
	if (typeof value !== "object" || value === null) return false;
	const v = value as Record<string, unknown>;
	return isLanguageTag(v.target) && isLanguageTag(v.native);
}

function isLanguageTag(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(value);
}

// ─── 2. Audio blocks in markdown ─────────────────────────────────────────────
//
//   ```say                      ```listen
//   你好，请问几位？ | Nǐ hǎo, qǐngwèn jǐ wèi? | Hello, how many of you?
//   ```
//
// One utterance per line: `text | reading | gloss`, the last two optional.
// `say`    — text visible; each line can be played, played slowly, and
//            shadowed (the learner records themself against it).
// `listen` — audio only; text, reading and gloss stay hidden until the
//            learner chooses to reveal them.
// An optional first line `@<cast id or name>` picks that scene character's
// voice. Blocks are valid anywhere markdown renders: teacher prose, question
// text, problem statements, worked steps, the model solution.

export interface SayLine {
	text: string;
	reading?: string;
	gloss?: string;
}

export interface SayBlock {
	speaker?: string;
	lines: SayLine[];
}

export function parseSayBlock(source: string): SayBlock {
	const block: SayBlock = { lines: [] };
	for (const raw of source.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line) continue;
		if (block.lines.length === 0 && block.speaker === undefined && line.startsWith("@")) {
			const speaker = line.slice(1).trim();
			if (speaker) block.speaker = speaker;
			continue;
		}
		// A full-width bar is what CJK keyboards produce; accept both.
		const [text, reading, gloss] = line.split(/\s*[|｜]\s*/).map((part) => part.trim());
		if (!text) continue;
		block.lines.push({ text, ...(reading ? { reading } : {}), ...(gloss ? { gloss } : {}) });
	}
	return block;
}

// ─── 3. Spoken answers ───────────────────────────────────────────────────────
//
// quiz / probe gain `answerType: "spoken"`. Tool fields:
//   referenceAnswer  REQUIRED — what an acceptable answer must contain.
//   expected         optional target-language utterance the learner is asked
//                    to say verbatim (read-aloud / shadow). Present → the
//                    client also runs the acoustic comparison against it.
// The learner records; local speech recognition produces the transcript.
// Typing is always available as a fallback (no microphone, no service).
// The model judges, exactly as for the other open answer types.

export type SpeechScoringMode = "phoneme-gop" | "text-confidence-only" | "direct-audio";

export function isForeignSpokenLang(lang: string): boolean {
	return /^[a-z]{2,3}(?:[-_][a-z0-9]+)*$/i.test(lang) && !/^(?:zh(?:[-_]|$)|und$)/i.test(lang);
}

export interface SpeechObservation {
	category: "pronunciation" | "fluency" | "grammar" | "wording" | "stress" | "clarity" | "omission";
	excerpt: string;
	detail: string;
}

export interface DirectSpeechFeedback {
	modelFallback?: string;
	observations?: SpeechObservation[];
	chineseTerms?: Array<{ chinese: string; english: string }>;
	recast?: string;
	shadowPractice?: { target: string; transcript: string; observations?: SpeechObservation[] };
}

/** Rough, UNCALIBRATED acoustic notes. They tell the teacher where to
 *  listen; they are never a grade and never shown as one. */
export interface SpeechAssessmentSummary extends DirectSpeechFeedback {
	verbatimTranscript?: string;
	/** 0–100: share of the expected words recognised in order. */
	textAgreement?: number;
	/** Words of the reference sentence that were not heard. */
	missedWords?: string[];
	/** The least consistent words (phoneme GOP, uncalibrated), worst first;
	 *  `sounds` lists expected→heard phones, e.g. "θ→s". */
	weakWords?: Array<{ word: string; score: number; sounds?: string[] }>;
	/** A sound that is weak repeatedly: "θ heard as s in 3 of 4 uses (think, thing)". */
	patterns?: Array<{ phone: string; heardAs?: string; weak: number; uses: number; examples: string[] }>;
	/** Words the recogniser was unsure of: a listener may not catch them. */
	unclearWords?: string[];
	/** 0–100: relative pitch-contour similarity to a synthesised reference. */
	pitchSimilarity?: number;
	/** Pitch range (10th–90th percentile, semitones); flat = under 4. */
	intonation?: { rangeSemitones: number; flat: boolean };
	/** "text-confidence-only" = no acoustic model for this language. */
	scoringMode?: SpeechScoringMode;
	/** What pronunciation was compared with: the question's sentence, or —
	 *  for free speech — the learner's own recognised words. */
	reference?: "expected" | "transcript";
	fluency?: SpeechFluency;
	/** Recording level problems that affect everything above. */
	recording?: { quiet?: boolean; clipped?: boolean };
}

/** From the recogniser's word timings. */
export interface SpeechFluency {
	rate: number;
	rateUnit: "words/min" | "characters/min";
	syllablesPerSecond: number;
	/** Syllables per second with pauses of 0.25 s or more removed. */
	articulationSyllablesPerSecond: number;
	speakingSeconds: number;
	/** Share of the speaking span spent in pauses. */
	pauseRatio: number;
	pauses: number;
	/** Pauses of 0.7 s or more, and whether they fell inside a sentence. */
	longPauses: Array<{ after: string; before: string; seconds: number; where: "between sentences" | "mid-sentence" }>;
	longestPauseSeconds: number;
	/** Average words spoken between pauses. */
	meanRunWords: number;
	fillers: string[];
	/** Repeated words or phrases ("I I", "I think I think"). */
	repeats: string[];
}

/** Rides QuestionAnswerData.spoken for answerType "spoken". */
export interface SpokenAnswer {
	/** What recognition heard, or what the learner typed. */
	transcript: string;
	via: "speech" | "typed";
	/** Language recognition detected, when it reported one. */
	lang?: string;
	assessment?: SpeechAssessmentSummary;
}

// ─── 4. Scene practice ───────────────────────────────────────────────────────
//
// `problem` gains mode "scene" and a `scene` argument. The practitioner is
// the DIRECTOR: before the learner sees anything it commits the setting,
// the cast, and the beats — each beat one engineered demand whose natural
// way through is a target generator. While the scene runs the practitioner
// is silent: each cast member is its own agent (own persona prompt, cheap
// model slot) and answers the learner directly. The practitioner returns as
// COACH when the learner asks for help (hint ladder), and at the end to
// `conclude` — outcome, rung and miss class become the review evidence, as
// for any practice problem. The learner never grades themself.

export interface SceneCastMember {
	/** Short stable id, unique within the scene ("waiter"). */
	id: string;
	/** Display name in the target language's world ("小林"). */
	name: string;
	/** Who they are, how they talk, what they want. Hidden from the learner. */
	persona: string;
	gender?: "f" | "m";
	/** Optional explicit voice id. Normally absent: the client assigns a
	 *  stable voice per cast member from the local voice list. */
	voice?: string;
}

export interface SceneBeat {
	id: string;
	/** Cast id of the character who drives this beat. */
	speaker: string;
	/** What the character is trying to get done here. Hidden. */
	intent: string;
	/** What the learner must manage to say or understand. Hidden. */
	demand: string;
	/** One good way to say it, in the target language. Hidden until reveal. */
	expected?: string;
	/** Proposition ids this beat exercises. */
	target?: string[];
	/** Index into `goals` that completing this beat fulfils, if any. */
	goal?: number;
}

export interface SceneSpec {
	/** Where we are and what is going on — native language, shown. */
	setting: string;
	/** Who the learner is in the scene — native language, shown. */
	learnerRole: string;
	/** 1–4 things to get done, as situations — never naming a pattern. Shown. */
	goals: string[];
	/** 1–3 characters. */
	cast: SceneCastMember[];
	/** 2–8 beats in order. */
	beats: SceneBeat[];
	/** The first line, spoken to the learner as the scene opens. */
	opening: { speaker: string; text: string };
}

/** One spoken line. Persisted as a custom marker message
 *  (`customType: "scene-line"`, this object as `details`); the opening line
 *  is not persisted — it is `spec.opening`. */
export interface SceneLine {
	modelFallback?: string;
	problemCallId: string;
	role: "learner" | "character";
	/** Cast id, for character lines. */
	speaker?: string;
	text: string;
	/** The beat that was active when the line was spoken. */
	beat?: string;
	/** Character lines: did the learner's preceding line meet the demand? */
	beatStatus?: "hold" | "advance" | "done";
	/** Learner lines. */
	via?: "speech" | "typed";
	assessment?: SpeechAssessmentSummary;
}

/** The fold the UI renders from: `sceneStateOf(messages, problemCallId)`
 *  in src/core/scene.ts. */
export interface SceneState {
	problemCallId: string;
	spec: SceneSpec;
	/** Opening line first, then every persisted line in order. */
	lines: SceneLine[];
	/** Null once every beat is done. */
	activeBeat: string | null;
	/** Parallel to spec.goals. */
	goalsDone: boolean[];
	/** Every beat done; the practitioner has not necessarily concluded yet. */
	finished: boolean;
	/** A clean `conclude` followed the scene. */
	concluded: boolean;
}

/** POST /api/chats/:id/scene — one learner line in, the character reply out.
 *  Not an agent turn: no practitioner inference happens here. */
export interface SceneTurnRequest {
	problemCallId: string;
	text: string;
	via: "speech" | "typed";
	assessment?: SpeechAssessmentSummary;
	/** One id per deliberate send; a network retry reuses it. */
	clientRequestId: string;
}

export interface SceneTurnResponse {
	/** The learner's line followed by one or two character lines. */
	lines: SceneLine[];
	activeBeat: string | null;
	goalsDone: boolean[];
	finished: boolean;
}

// Asking the coach and ending the scene are ordinary practice turns through
// POST /api/chat:
//   { type: "scene-coach", problemCallId, text }   → the coach answers (a hint)
//   { type: "scene-end",   problemCallId }         → the practitioner concludes
