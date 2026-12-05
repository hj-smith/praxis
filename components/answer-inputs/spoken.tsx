"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { PitchChart } from "@/components/speech/pitch-chart";
import type { SpeechAnalysis } from "@/components/speech/types";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { MicrophoneInput } from "@/components/speech/microphone-input";
import { useSpeech } from "@/components/speech/use-speech";
import { languageJson, useLanguageContext, useLanguageReady } from "@/components/language/language-context";
import type { AnswerRequest, QuizToolInput, SpeechObservation, SpokenAnswer } from "@/src/core";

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

function useRecordingPlayback() {
	const current = useRef<string | undefined>(undefined);
	const [url, setUrl] = useState<string>();
	const replace = useCallback((audio?: Blob) => {
		if (current.current) URL.revokeObjectURL(current.current);
		current.current = audio && URL.createObjectURL(audio);
		setUrl(current.current);
	}, []);
	useEffect(() => () => {
		if (current.current) URL.revokeObjectURL(current.current);
	}, []);
	return [url, replace] as const;
}

function RecordingPlayback({ url, label }: { url?: string; label: string }) {
	if (!url) return null;
	return <div className="min-w-0 space-y-1">
		<p className="text-xs font-medium text-muted-foreground">{label}</p>
		<audio key={url} src={url} controls preload="metadata" aria-label={label} className="h-10 w-full min-w-0 max-w-full" />
	</div>;
}

function SpeechObservations({ notes }: { notes?: SpeechObservation[] }) {
	const t = useT();
	if (!notes?.length) return null;
	return <ul className="space-y-2" data-testid="speech-observations">
		{notes.slice(0, 3).map(({ category, excerpt, detail }, index) => <li key={index} className="break-words border-l-2 border-primary/30 pl-3 text-sm leading-relaxed">
			<span className="mr-2 text-xs font-semibold text-primary">{t(`lang.direct.${category}`)}</span>
			{excerpt && <q className="font-medium text-foreground">{excerpt}</q>}
			<p className="text-muted-foreground">{detail}</p>
		</li>)}
	</ul>;
}

function VerbatimTranscript({ text, terms }: { text: string; terms: Set<string> }) {
	const escaped = [...terms].filter(Boolean).sort((a, b) => b.length - a.length)
		.map((term) => term.replace(/[.*+?^\${}()|[\]\\]/g, "\\$&"));
	const parts = escaped.length ? text.split(new RegExp("(" + escaped.join("|") + ")", "gu")) : [text];
	return <p data-testid="speech-verbatim-transcript" className="whitespace-pre-wrap break-words text-sm leading-7">
		{parts.map((part, index) => terms.has(part)
			? <mark key={index} className="rounded-sm bg-primary/15 px-0.5 font-medium text-foreground">{part}</mark>
			: part)}
	</p>;
}

function SaveSpokenTerm({ chinese, english, sentence, disabled }: {
	chinese: string; english: string; sentence?: string; disabled: boolean;
}) {
	const t = useT();
	const [state, setState] = useState<"saving" | "saved" | "failed">();
	const save = async () => {
		setState("saving");
		try {
			await languageJson("/api/language/notebook", {
				method: "POST", headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ word: english, lang: "en", meaning: chinese, sentence, native: "zh-CN" }),
			});
			setState("saved");
		} catch { setState("failed"); }
	};
	return <div className="inline-flex max-w-full flex-wrap items-center gap-x-2 rounded-lg border border-border/70 bg-background px-2 py-1 text-sm">
		<span className="min-w-0 break-words">{chinese} → {english}</span>
		<Button type="button" size="sm" variant="ghost" className="min-h-9 px-2 text-primary"
			disabled={disabled || state === "saved" || state === "saving"} onClick={() => void save()}>
			{t(state === "saved" ? "lang.direct.saved" : state === "saving" ? "lang.direct.saving" : "lang.direct.save")}
		</Button>
		{state === "failed" && <span role="alert" className="text-xs text-destructive">{t("lang.direct.saveFailed")}</span>}
	</div>;
}

function DirectSpeechNotes({ answer, actions, disabled = false }: {
	answer: SpokenAnswer; actions?: ReactNode; disabled?: boolean;
}) {
	const t = useT();
	const feedback = answer.assessment!;
	return <aside data-testid="direct-speech-feedback" className="min-w-0 space-y-3 rounded-xl border border-border bg-muted/25 p-3 sm:p-4">
		<p className="text-sm font-semibold text-foreground">{t("lang.direct.verbatim")}</p>
		<VerbatimTranscript text={feedback.verbatimTranscript ?? answer.transcript} terms={new Set(feedback.chineseTerms?.map(({ chinese }) => chinese))} />
		{Boolean(feedback.chineseTerms?.length) && <div className="flex flex-wrap gap-2">
			{feedback.chineseTerms!.map(({ chinese, english }) => actions
				? <SaveSpokenTerm key={chinese} chinese={chinese} english={english} sentence={feedback.recast} disabled={disabled} />
				: <span key={chinese} className="rounded-md border px-2 py-1 text-sm">{chinese} → {english}</span>)}
		</div>}
		<SpeechObservations notes={feedback.observations} />
		{feedback.recast && <div className="min-w-0 space-y-2 rounded-lg bg-background p-3">
			<p className="text-sm font-semibold">{t("lang.direct.recast")}</p>
			<p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{feedback.recast}</p>
			{actions}
		</div>}
		{!actions && feedback.shadowPractice && <div className="space-y-2 border-t pt-3">
			<p className="text-sm font-semibold">{t("lang.direct.shadow")}</p>
			<p className="break-words text-sm">{feedback.shadowPractice.transcript}</p>
			<SpeechObservations notes={feedback.shadowPractice.observations} />
		</div>}
	</aside>;
}

export function SpeechAnswerNotes({ answer, analysis }: { answer: SpokenAnswer; analysis?: SpeechAnalysis }) {
	const t = useT();
	const summary = answer.assessment;
	if (!summary) return null;
	if (summary.scoringMode === "direct-audio") return <DirectSpeechNotes answer={answer} />;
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
			{summary.modelFallback && <p role="status">{summary.modelFallback}</p>}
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
					{summary.reference !== "transcript" && summary.pitchSimilarity !== undefined && <p>{t("lang.analysis.similarity", { value: Math.round(summary.pitchSimilarity) })}</p>}
				</NoteRow>}
				{(summary.recording?.quiet || summary.recording?.clipped) && <NoteRow label={t("lang.analysis.recording")}>
					{summary.recording.quiet && <p>{t("lang.analysis.quiet")}</p>}
					{summary.recording.clipped && <p>{t("lang.analysis.clipped")}</p>}
				</NoteRow>}
			</dl>
			{analysis?.reference === "expected" && analysis.intonation && analysis.intonation.learner.length > 0 && <PitchChart learner={analysis.intonation.learner} reference={analysis.intonation.reference} />}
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
	const [primaryBusy, setPrimaryBusy] = useState(false);
	const [shadowBusy, setShadowBusy] = useState(false);
	const [shadowOpen, setShadowOpen] = useState(Boolean(value.spoken?.assessment?.shadowPractice));
	const [audioUrl, replaceAudio] = useRecordingPlayback();
	const [shadowUrl, replaceShadowAudio] = useRecordingPlayback();
	const recordingBusy = primaryBusy || shadowBusy;
	const tts = useSpeech();
	const answer = value.spoken;
	const feedback = answer?.assessment;
	const recast = feedback?.recast;
	const lang = input.lang?.trim() || language?.target || inferSpokenLanguage(input.question) || "auto";
	const [analysis, setAnalysis] = useState<SpeechAnalysis>();
	const update = (spoken: SpokenAnswer, latest?: SpeechAnalysis) => {
		setAnalysis(latest);
		onChange({ ...value, spoken, text: spoken.transcript });
	};
	const handleBusy = useCallback((busy: boolean) => setPrimaryBusy(busy), []);
	const handleShadowBusy = useCallback((busy: boolean) => setShadowBusy(busy), []);
	useEffect(() => { onBusyChange?.(recordingBusy); }, [onBusyChange, recordingBusy]);
	const speechButtons = () => ([1, 0.75].map((speed) => <Button key={speed} type="button" variant="outline" size="sm"
		className="min-h-11" disabled={disabled || recordingBusy}
		onClick={() => void tts.speak(recast!, { lang, speed }).catch(() => {})}>
		{t(speed === 1 ? "lang.direct.play" : "lang.direct.playSlow")}
	</Button>));

	return (
		<div className="mb-3 space-y-3" data-testid="spoken-answer-input">
			{micBlocked && <p role="status" className="text-sm text-muted-foreground">{t("lang.answer.micUnavailable")}</p>}
			{!typing && <MicrophoneInput
				onUnavailable={() => { setMicBlocked(true); setTyping(true); }}
				lang={lang}
				context={[input.question, input.details].filter(Boolean).join("\n")}
				expected={input.expected}
				native={language?.native}
				onAudioRecorded={replaceAudio}
				analyse
				large
				label={!languageReady ? t("lang.loadingSessionLanguage") : answer ? t("lang.answer.rerecord") : t("lang.answer.record")}
				disabled={disabled || !languageReady || shadowBusy}
				onBusyChange={handleBusy}
				onTranscript={(spoken, latest) => {
					setShadowOpen(false);
					replaceShadowAudio();
					update(spoken, latest);
				}}
				onRetryTranscript={(previous, spoken, latest) => {
					if (value.spoken?.via !== "speech" || value.spoken.transcript !== previous) return false;
					update(spoken, latest);
					return true;
				}}
			/>}
			<RecordingPlayback url={audioUrl} label={t("lang.direct.originalAudio")} />
			{answer && feedback?.scoringMode === "direct-audio" && <DirectSpeechNotes answer={answer} disabled={disabled}
				actions={<div className="flex flex-wrap gap-2">
					{recast && speechButtons()}
					{recast && <Button type="button" className="min-h-11" aria-expanded={shadowOpen}
						disabled={disabled || recordingBusy} onClick={() => setShadowOpen(true)}>{t("lang.direct.startShadow")}</Button>}
				</div>} />}
			{shadowOpen && answer && feedback && recast && <section aria-label={t("lang.direct.shadow")}
				data-testid="speech-shadow-practice" className="min-w-0 space-y-3 rounded-xl border border-primary/30 bg-primary/5 p-3 sm:p-4">
				<p className="text-sm font-semibold">{t("lang.direct.shadow")}</p>
				<p className="break-words text-sm leading-relaxed">{recast}</p>
				<div className="flex flex-wrap gap-2">{speechButtons()}</div>
				<MicrophoneInput lang={lang} expected={recast} native={language?.native} analyse disabled={disabled || primaryBusy}
					label={shadowUrl ? t("lang.direct.repeatShadow") : t("lang.direct.recordShadow")}
					onBusyChange={handleShadowBusy} onAudioRecorded={replaceShadowAudio}
					onTranscript={(read, result) => {
						if (!result) return;
						update({ ...answer, assessment: { ...feedback,
							shadowPractice: { target: recast, transcript: read.transcript, observations: result.observations },
						} }, analysis);
					}} />
				<RecordingPlayback url={shadowUrl} label={t("lang.direct.shadowAudio")} />
				{feedback.shadowPractice && <p className="break-words text-sm">{feedback.shadowPractice.transcript}</p>}
				<SpeechObservations notes={feedback.shadowPractice?.observations} />
			</section>}
			{tts.error && <p role="alert" className="text-xs text-destructive">{t("lang.direct.playbackFailed")}</p>}
			{(typing || answer) && <div className="space-y-2">
				<label htmlFor={`${idPrefix}-spoken`} className="block text-sm font-medium">
					{feedback?.scoringMode === "direct-audio" ? t("lang.direct.edit") : answer?.via === "speech" ? t("lang.answer.heard") : t("lang.answer.typed")}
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
				{answer && feedback?.scoringMode !== "direct-audio" && <SpeechAnswerNotes answer={answer} analysis={answer.via === "speech" ? analysis : undefined} />}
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
