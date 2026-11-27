"use client";

import { useState } from "react";
import { EyeIcon, EyeOffIcon, LoaderCircleIcon, SquareIcon, TurtleIcon, Volume2Icon } from "lucide-react";
import { parseSayBlock, type SayLine } from "@/src/core";
import { useT } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { useLanguageReady, useSpeechLanguage } from "./language-context";
import { useSceneVoice } from "./scene-voices";
import { isSpeechCancelled, useSpeech } from "@/components/speech/use-speech";
import { splitIntoSpeakableSentences, usePrefetchSpeech } from "@/components/speech/prefetch-queue";
import { RecordButton } from "@/components/speech/record-button";
import { PitchChart } from "@/components/speech/pitch-chart";
import { assessAudio } from "@/components/speech/recognize";
import type { SpeechAssessment } from "@/components/speech/types";

function ComparedSentence({ text, words }: { text: string; words: SpeechAssessment["words"] }) {
	const average = words.reduce((total, word) => total + word.score, 0) / words.length;
	const weakest = words.filter((word) => word.score < average).sort((a, b) => a.score - b.score).slice(0, 3).map(({ w }) => w);
	if (weakest.length === 0) return <p className="text-base leading-8">{text}</p>;
	const parts = text.split(new RegExp(`(${weakest.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "giu"));
	return <p className="text-base leading-8">{parts.map((part, index) =>
		weakest.some((word) => word.toLocaleLowerCase() === part.toLocaleLowerCase())
			? <mark key={index} className="rounded-sm bg-primary/15 px-0.5 text-foreground underline decoration-primary decoration-dotted underline-offset-4">{part}</mark>
			: <span key={index}>{part}</span>)}
	</p>;
}

function SayRow({ line, index, listen, speaker, nextLineText }: {
	line: SayLine; index: number; listen: boolean; speaker?: string; nextLineText?: string;
}) {
	const t = useT();
	const lang = useSpeechLanguage(line.text);
	const languageReady = useLanguageReady();
	const voice = useSceneVoice(speaker);
	const speech = useSpeech();
	const prefetchSpeech = usePrefetchSpeech();
	const sentences = splitIntoSpeakableSentences(line.text, lang);
	const multiSentence = sentences.length > 1;
	const activeEngine = multiSentence ? prefetchSpeech : speech;
	const [visible, setVisible] = useState(!listen);
	const [comparison, setComparison] = useState<SpeechAssessment | null>(null);
	const [assessmentError, setAssessmentError] = useState(false);
	const [playbackError, setPlaybackError] = useState(false);
	const [speed, setSpeed] = useState(1);
	const play = async (rate: number) => {
		if (activeEngine.isSpeaking && speed === rate) {
			speech.stopSpeaking();
			prefetchSpeech.stopSpeaking();
			return;
		}
		speech.stopSpeaking();
		prefetchSpeech.stopSpeaking();
		setSpeed(rate);
		setPlaybackError(false);
		if (nextLineText) {
			const nextFirst = splitIntoSpeakableSentences(nextLineText, lang)[0];
			if (nextFirst) prefetchSpeech.prefetch(nextFirst, { lang, speed: rate, voice });
		}
		try {
			if (multiSentence) {
				await prefetchSpeech.speak(line.text, { lang, speed: rate, voice });
			} else {
				await speech.speak(line.text, { lang, speed: rate, voice });
			}
		} catch (error) {
			if (!isSpeechCancelled(error)) setPlaybackError(true);
		}
	};
	return (
		<div data-testid="say-line" className="min-w-0 space-y-2 border-b border-border py-4 last:border-0">
			{visible ? <div className="space-y-1" lang={lang}>
				<p className="!m-0 break-words text-[1.15em] leading-[1.85] text-foreground">{line.text}</p>
				{line.reading && <p className="!m-0 font-sans text-sm leading-7 tracking-[0.015em] text-muted-foreground">{line.reading}</p>}
				{line.gloss && <p className="!m-0 text-sm leading-6 text-muted-foreground">{line.gloss}</p>}
			</div> : <p className="!m-0 text-sm text-muted-foreground">{t("lang.listenLine", { n: index + 1 })}</p>}
			<div className="flex flex-wrap items-start gap-2">
				{[1, 0.75].map((rate) => {
					const active = activeEngine.isSpeaking && speed === rate;
					const label = active ? (activeEngine.playback === "loading" ? t("lang.loading") : t("lang.stop"))
						: rate === 1 ? t("lang.play") : t("lang.slow");
					return <Button key={rate} type="button" variant={active ? "secondary" : "outline"} size="sm"
						disabled={!languageReady}
						aria-label={`${label} · ${index + 1}`} aria-pressed={active} onClick={() => void play(rate)} className="min-h-10">
						{active ? (activeEngine.playback === "loading" ? <LoaderCircleIcon className="size-4 animate-spin" /> : <SquareIcon className="size-4" />)
							: rate === 1 ? <Volume2Icon className="size-4" /> : <TurtleIcon className="size-4" />}{label}
					</Button>;
				})}
				{!listen && <RecordButton disabled={!languageReady} onRecorded={async (audio) => {
					setAssessmentError(false);
					setComparison(null);
					try { setComparison(await assessAudio(audio, line.text, lang)); }
					catch { setAssessmentError(true); }
				}} />}
				{listen && <Button type="button" variant="ghost" size="sm" aria-expanded={visible}
					onClick={() => setVisible(!visible)} className="min-h-10">
					{visible ? <EyeOffIcon className="size-4" /> : <EyeIcon className="size-4" />}
					{visible ? t("lang.hideText") : t("lang.showText")}
				</Button>}
			</div>
			{activeEngine.fallback && <p role="status" className="!m-0 text-xs leading-5 text-muted-foreground">{t("lang.browserFallback")}</p>}
			{playbackError && <p role="alert" className="text-sm text-destructive">{t("lang.playbackFailed")}</p>}
			{assessmentError && <p role="alert" className="text-sm text-destructive">{t("lang.assessmentFailed")}</p>}
			{comparison && <section data-testid="shadow-comparison" className="space-y-3 rounded-lg border border-border bg-muted/25 p-3">
				<p className="!m-0 text-xs font-medium text-muted-foreground">{t("lang.rough")}</p>
				<p className="!m-0 text-sm">{t("lang.heard", { text: comparison.transcript })}</p>
				<p className="!m-0 text-xs text-muted-foreground">{t("lang.wordComparison")}</p>
				<ComparedSentence text={line.text} words={comparison.words} />
				{comparison.scoringMode === "text-confidence-only" && <p className="text-xs text-muted-foreground">{t("lang.textOnly")}</p>}
				<PitchChart {...comparison.pitch} />
			</section>}
		</div>
	);
}

export function SayBlock({ source, mode = "say" }: { source: string; mode?: "say" | "listen" }) {
	const block = parseSayBlock(source);
	return <div data-testid={`md-${mode}`} className="my-4 min-w-0 border-y border-border font-sans">
		{block.speaker && <p className="!mt-3 !mb-0 text-xs font-medium text-muted-foreground">{block.speaker}</p>}
		{block.lines.map((line, index) => <SayRow key={`${index}:${line.text}`} line={line} index={index}
			listen={mode === "listen"} speaker={block.speaker} nextLineText={block.lines[index + 1]?.text} />)}
	</div>;
}
