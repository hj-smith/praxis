"use client";

import { useCallback, useState, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { PitchChart } from "@/components/speech/pitch-chart";
import type { SpeechAnalysis } from "@/components/speech/types";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { MicrophoneInput } from "@/components/speech/microphone-input";
import { useLanguageContext, useLanguageReady } from "@/components/language/language-context";
import type { AnswerRequest, QuizToolInput, SpokenAnswer } from "@/src/core";

const SPOKEN_LANGUAGES = [
	["en", "英语|英文|英語", "English"],
	["zh", "中文|汉语|漢語|普通话|普通話|华语|華語", "Chinese|Mandarin"],
	["ja", "日语|日文|日語", "Japanese"],
	["ko", "韩语|韩文|韓語|韓文", "Korean"],
	["fr", "法语|法文|法語", "French"],
	["de", "德语|德文|德語", "German"],
	["es", "西班牙语|西班牙語", "Spanish"],
	["it", "意大利语|義大利語", "Italian"],
	["pt", "葡萄牙语|葡萄牙語", "Portuguese"],
	["ru", "俄语|俄文|俄語", "Russian"],
	["ar", "阿拉伯语|阿拉伯語", "Arabic"],
] as const;

function inferSpokenLanguage(question: string): string | undefined {
	const instruction = /(?:说|說|讲|講|朗读|朗讀|口述|口头|口頭|回答|表达|表達|描述|介绍|介紹|复述|複述|解释|解釋|作答|讲述|講述)/u;
	const requested = SPOKEN_LANGUAGES.flatMap(([tag, chinese, english]) => {
		const zh = new RegExp(`用\\s*(?:${chinese})\\s*(?:${instruction.source}|\\d+\\s*[秒分]|[：:])`, "u").exec(question);
		const en = new RegExp(`\\bin\\s+(?:${english})\\b`, "iu").exec(question);
		return [zh, en].filter((match) => match !== null).map((match) => ({ tag, index: match.index }));
	});
	return requested.sort((a, b) => a.index - b.index)[0]?.tag;
}

function NoteRow({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="grid grid-cols-[4.5rem_1fr] gap-x-2 gap-y-0.5">
			<dt className="font-medium text-foreground">{label}</dt>
			<dd className="min-w-0 space-y-0.5">{children}</dd>
		</div>
	);
}

/** The transcript with weak and unclear words marked. */
function MarkedTranscript({ analysis }: { analysis: SpeechAnalysis }) {
	const t = useT();
	const weak = new Set(analysis.pronunciation?.weakWords.map(({ w }) => w) ?? []);
	return (
		<p className="text-sm leading-7 text-foreground" data-testid="speech-marked-transcript">
			{analysis.words.map((word, index) => {
				const unclear = word.prob !== null && word.prob < 0.5;
				const isWeak = weak.has(word.w);
				const sep = index > 0 && !/^[\p{P}]/u.test(word.w) && !/[⺀-鿿぀-ヿ가-힯]/u.test(word.w) ? " " : "";
				return <span key={index}>{sep}<span
					title={isWeak ? t("lang.analysis.weakMark") : unclear ? t("lang.analysis.unclearMark") : undefined}
					className={cn(isWeak && "rounded-sm bg-primary/15 underline decoration-primary decoration-dotted underline-offset-4",
						unclear && !isWeak && "text-muted-foreground underline decoration-muted-foreground decoration-wavy underline-offset-4")}>
					{word.w}</span></span>;
			})}
		</p>
	);
}

export function SpeechAnswerNotes({ answer, analysis }: { answer: SpokenAnswer; analysis?: SpeechAnalysis }) {
	const t = useT();
	const summary = answer.assessment;
	if (!summary) return null;
	const fluency = summary.fluency;
	const midPauses = fluency?.longPauses.filter((pause) => pause.where === "mid-sentence") ?? [];
	const rateUnit = fluency?.rateUnit === "characters/min" ? t("lang.analysis.perMinChars") : t("lang.analysis.perMinWords");
	const sound = (value: string) => `/${value}/`;
	return (
		<aside className="space-y-2 rounded-md border border-border/70 bg-muted/30 p-3 text-xs leading-relaxed text-muted-foreground"
			data-testid="speech-answer-notes">
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<p className="text-sm font-medium text-foreground">{t("lang.analysis.title")}</p>
				<p>{t("lang.answer.rough")}</p>
			</div>
			{analysis && answer.via === "speech" && <MarkedTranscript analysis={analysis} />}
			<dl className="space-y-2">
				{summary.scoringMode === "phoneme-gop" ? <NoteRow label={t("lang.analysis.pronunciation")}>
					{summary.patterns?.map((pattern) => <p key={pattern.phone}>
						{pattern.heardAs
							? t("lang.analysis.pattern", { phone: sound(pattern.phone), heard: sound(pattern.heardAs), weak: pattern.weak, uses: pattern.uses, examples: pattern.examples.join("、") })
							: t("lang.analysis.patternUnclear", { phone: sound(pattern.phone), weak: pattern.weak, uses: pattern.uses, examples: pattern.examples.join("、") })}
					</p>)}
					{summary.weakWords?.length ? <p>{t("lang.analysis.weakWords", {
						words: summary.weakWords.map(({ word, sounds }) => sounds?.length ? `${word}（${sounds.map((s) => s.split("→").map(sound).join("→")).join("，")}）` : word).join(" · "),
					})}</p> : !summary.patterns?.length && <p>{t("lang.analysis.noWeak")}</p>}
					{summary.missedWords?.length ? <p>{t("lang.analysis.missed", { words: summary.missedWords.join(" · ") })}</p> : null}
					{summary.reference === "transcript" && <p className="text-muted-foreground/80">{t("lang.analysis.selfReference")}</p>}
				</NoteRow> : <NoteRow label={t("lang.analysis.pronunciation")}><p>{t("lang.answer.textOnly")}</p></NoteRow>}
				{summary.unclearWords?.length ? <NoteRow label={t("lang.analysis.clarity")}>
					<p>{t("lang.analysis.unclear", { words: summary.unclearWords.join(" · ") })}</p>
				</NoteRow> : null}
				{fluency && <NoteRow label={t("lang.analysis.fluency")}>
					<p>{t("lang.analysis.rate", { rate: fluency.rate, unit: rateUnit, seconds: fluency.speakingSeconds })}</p>
					<p>{t("lang.analysis.pauses", { pauses: fluency.pauses, longest: fluency.longestPauseSeconds, run: fluency.meanRunWords })}</p>
					{midPauses.length > 0 && <p>{t("lang.analysis.midPauses", {
						list: midPauses.map((pause) => t("lang.analysis.pauseAt", { after: pause.after, seconds: pause.seconds })).join("；"),
					})}</p>}
					{fluency.fillers.length > 0 && <p>{t("lang.analysis.fillers", { count: fluency.fillers.length, words: [...new Set(fluency.fillers)].join(" · ") })}</p>}
					{fluency.repeats.length > 0 && <p>{t("lang.analysis.repeats", { words: fluency.repeats.join(" · ") })}</p>}
				</NoteRow>}
				{summary.intonation && <NoteRow label={t("lang.analysis.intonation")}>
					<p>{t(summary.intonation.flat ? "lang.analysis.flat" : "lang.analysis.range", { range: summary.intonation.rangeSemitones })}</p>
					{summary.pitchSimilarity !== undefined && <p>{t("lang.analysis.similarity", { value: Math.round(summary.pitchSimilarity) })}</p>}
				</NoteRow>}
				{(summary.recording?.quiet || summary.recording?.clipped) && <NoteRow label={t("lang.analysis.recording")}>
					{summary.recording.quiet && <p>{t("lang.analysis.quiet")}</p>}
					{summary.recording.clipped && <p>{t("lang.analysis.clipped")}</p>}
				</NoteRow>}
			</dl>
			{analysis?.intonation && analysis.intonation.learner.length > 0 && <PitchChart learner={analysis.intonation.learner} reference={analysis.intonation.reference} />}
			<p>{t("lang.answer.coachHint")}</p>
		</aside>
	);
}

export function SpokenAnswerInput({
	input, value, onChange, disabled = false, idPrefix, onBusyChange,
}: {
	input: QuizToolInput;
	value: AnswerRequest;
	onChange: (value: AnswerRequest) => void;
	disabled?: boolean;
	idPrefix: string;
	onBusyChange?: (busy: boolean) => void;
}) {
	const t = useT();
	const language = useLanguageContext();
	const languageReady = useLanguageReady();
	const [micBlocked, setMicBlocked] = useState(false);
	const [typing, setTyping] = useState(value.spoken?.via === "typed");
	const [recordingBusy, setRecordingBusy] = useState(false);
	const answer = value.spoken;
	const lang = input.lang?.trim() || language?.target || inferSpokenLanguage(input.question) || "auto";
	const [analysis, setAnalysis] = useState<SpeechAnalysis>();
	const update = (spoken: SpokenAnswer, latest?: SpeechAnalysis) => {
		setAnalysis(latest);
		onChange({ ...value, spoken, text: spoken.transcript });
	};
	const handleBusy = useCallback((busy: boolean) => {
		setRecordingBusy(busy);
		onBusyChange?.(busy);
	}, [onBusyChange]);

	return (
		<div className="mb-3 space-y-3" data-testid="spoken-answer-input">
			{micBlocked && <p role="status" className="text-sm text-muted-foreground">{t("lang.answer.micUnavailable")}</p>}
			{!typing && <MicrophoneInput
				onUnavailable={() => { setMicBlocked(true); setTyping(true); }}
				lang={lang}
				context={[input.question, input.details].filter(Boolean).join("\n")}
				expected={input.expected}
				analyse
				large
				label={!languageReady ? t("lang.loadingSessionLanguage") : answer ? t("lang.answer.rerecord") : t("lang.answer.record")}
				disabled={disabled || !languageReady}
				onBusyChange={handleBusy}
				onTranscript={update}
				onRetryTranscript={(previous, spoken, latest) => {
					if (value.spoken?.via !== "speech" || value.spoken.transcript !== previous) return false;
					update(spoken, latest);
					return true;
				}}
			/>}
			{(typing || answer) && <div className="space-y-2">
				<label htmlFor={`${idPrefix}-spoken`} className="block text-sm font-medium">
					{answer?.via === "speech" ? t("lang.answer.heard") : t("lang.answer.typed")}
				</label>
				<Textarea
					id={`${idPrefix}-spoken`}
					value={answer?.transcript ?? ""}
					disabled={disabled || recordingBusy}
					placeholder={t("lang.answer.placeholder")}
					className="min-h-24 resize-y text-base leading-relaxed"
					onChange={(event) => answer?.via === "speech" && answer.assessment
						// Correcting a misheard word keeps the recording's analysis.
						? update({ ...answer, transcript: event.target.value }, analysis)
						: update({ transcript: event.target.value, via: "typed", lang: lang === "auto" ? undefined : lang })}
				/>
				{answer?.via === "speech" && <p className="text-xs leading-relaxed text-muted-foreground">{t("lang.answer.editHint")}</p>}
				{answer && <SpeechAnswerNotes answer={answer} analysis={answer.via === "speech" ? analysis : undefined} />}
			</div>}
			<Button type="button" variant="ghost" size="sm" disabled={disabled}
				onClick={() => {
					setTyping((current) => !current);
					handleBusy(false);
				}} className="min-h-11">
				{typing ? t("lang.answer.speakInstead") : t("lang.answer.typeInstead")}
			</Button>
		</div>
	);
}
