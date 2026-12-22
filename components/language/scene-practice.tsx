"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SelectionToolbar } from "@/components/selection-toolbar";
import { createWordActions } from "./word-tools";
import { LoaderCircleIcon } from "lucide-react";
import type { SceneLine, SceneState, SceneTurnRequest, SceneTurnResponse, SpokenAnswer } from "@/src/core";
import { Button } from "@/components/ui/button";
import { isSpeechCancelled, useSpeech } from "@/components/speech/use-speech";
import { useI18n, useT } from "@/lib/i18n";
import { useLanguageContext, useLanguageReady, useSpeechLanguage } from "./language-context";
import { SceneHeader } from "./scene-header";
import { SceneLineRow } from "./scene-lines";
import { SceneComposer } from "./scene-composer";
import { SceneCoachInput, SceneCoachNotes, type SceneCoachNote } from "./scene-coach";
import { SceneRecap, type SceneConclusion } from "./scene-recap";
import { SceneVoicesProvider, useSceneVoices } from "./scene-voices";

export interface ScenePracticeProps {
	state: SceneState;
	chatId: string;
	onCoach: (text: string) => void | Promise<void>;
	onEnd: () => void | Promise<void>;
	coachNotes?: readonly SceneCoachNote[];
	coachBusy?: boolean;
	onStateChange?: (state: SceneState) => void;
	conclusion?: SceneConclusion;
	disabled?: boolean;
}

interface PendingSceneTurn {
	request: SceneTurnRequest;
	base: SceneState;
}

async function readSceneError(response: Response): Promise<string> {
	const text = await response.text().catch(() => "");
	try {
		const body = JSON.parse(text) as { error?: string };
		if (body?.error) return body.error;
	} catch { /* plain text response */ }
	return text.trim() || `HTTP ${response.status}`;
}

export function ScenePractice(props: ScenePracticeProps) {
	return <ScenePracticeSession key={props.state.problemCallId} {...props} />;
}

function ScenePracticeSession({
	state, chatId, onCoach, onEnd, coachNotes = [], coachBusy = false, onStateChange, conclusion, disabled = false,
}: ScenePracticeProps) {
	const t = useT();
	const { locale } = useI18n();
	const language = useLanguageContext();
	const languageReady = useLanguageReady();
	const lang = useSpeechLanguage(state.spec.opening.text);
	const native = language?.native ?? locale;
	const [scene, setScene] = useState(state);
	const [pending, setPending] = useState<PendingSceneTurn | null>(null);
	const [sending, setSending] = useState(false);
	const [sendError, setSendError] = useState<string | null>(null);
	const [ending, setEnding] = useState(false);
	const [endError, setEndError] = useState<string | null>(null);
	const [recording, setRecording] = useState(false);
	const [autoRead, setAutoRead] = useState(true);
	const [listenOnly, setListenOnly] = useState(false);
	const [activeLine, setActiveLine] = useState<number | null>(null);
	const [audioError, setAudioError] = useState<string | null>(null);
	const { voices, ready: voicesReady } = useSceneVoices(scene.spec.cast, lang);
	const speech = useSpeech();
	const heardCount = useRef(Math.max(0, state.lines.length - 1));
	const playbackRevision = useRef(0);
	const scrollRef = useRef<HTMLDivElement>(null);
	const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
	const wordActions = useMemo(() => createWordActions(t), [t]);
	const hasConclusion = conclusion !== undefined;

	useEffect(() => {
		setScene((current) => state.lines.length >= current.lines.length || state.concluded ? state : current);
	}, [state]);

	const stopAudio = useCallback(() => {
		playbackRevision.current++;
		speech.stopSpeaking();
	}, [speech.stopSpeaking]);

	const playLine = useCallback(async (line: SceneLine, index: number, speed: number) => {
		setActiveLine(index);
		setAudioError(null);
		try {
			await speech.speak(line.text, { lang, voice: voices[line.speaker!], speed });
			return true;
		} catch (error) {
			if (!isSpeechCancelled(error)) setAudioError(error instanceof Error && error.message ? error.message : String(error));
			return false;
		}
	}, [lang, voices, speech.speak]);

	useEffect(() => {
		if (!voicesReady || !languageReady) return;
		const start = heardCount.current;
		heardCount.current = scene.lines.length;
		const revision = playbackRevision.current;
		if (autoRead && !scene.concluded) {
			void (async () => {
				for (let index = start; index < scene.lines.length; index++) {
					const line = scene.lines[index]!;
					if (playbackRevision.current !== revision) break;
					if (line.role === "character" && !await playLine(line, index, 1)) break;
				}
			})();
		}
	}, [scene.lines, scene.concluded, autoRead, playLine, voicesReady, languageReady]);

	const end = useCallback(async () => {
		setEnding(true);
		setEndError(null);
		try {
			await onEnd();
		} catch (error) {
			setEnding(false);
			setEndError(error instanceof Error && error.message ? error.message : String(error));
		}
	}, [onEnd]);
	useEffect(() => {
		if (scene.finished && !scene.concluded && !ending && !endError) void end();
	}, [scene.finished, scene.concluded, ending, endError, end]);

	useEffect(() => {
		const scroller = scrollRef.current!;
		scroller.scrollTop = hasConclusion ? 0 : scroller.scrollHeight;
	}, [scene.lines.length, pending, coachNotes.length, hasConclusion]);

	const recordingChanged = useCallback((busy: boolean) => {
		setRecording(busy);
		if (busy) stopAudio();
	}, [stopAudio]);

	const deliver = async (turn: PendingSceneTurn) => {
		setSending(true);
		setSendError(null);
		try {
			const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/scene`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(turn.request),
			});
			if (!response.ok) throw new Error(await readSceneError(response));
			const result = await response.json() as SceneTurnResponse;
			const next: SceneState = {
				...turn.base,
				lines: [...turn.base.lines, ...result.lines],
				activeBeat: result.activeBeat,
				goalsDone: result.goalsDone,
				finished: result.finished,
			};
			setScene(next);
			setPending(null);
			onStateChange?.(next);
		} catch (error) {
			setSendError(error instanceof Error && error.message ? error.message : String(error));
		} finally {
			setSending(false);
		}
	};

	const send = (answer: SpokenAnswer) => {
		stopAudio();
		const turn: PendingSceneTurn = {
			base: scene,
			request: {
				problemCallId: scene.problemCallId,
				text: answer.transcript,
				via: answer.via,
				...(answer.assessment ? { assessment: answer.assessment } : {}),
				clientRequestId: crypto.randomUUID(),
			},
		};
		setPending(turn);
		void deliver(turn);
	};

	const lines: SceneLine[] = pending ? [...scene.lines, {
		problemCallId: scene.problemCallId, role: "learner", text: pending.request.text, via: pending.request.via,
	}] : scene.lines;
	const inactive = disabled || sending || pending !== null || ending || scene.concluded || coachBusy || !languageReady;

	return (
		<SceneVoicesProvider cast={scene.spec.cast} voices={voices}>
			<SelectionToolbar viewport={scrollElement} actions={wordActions} />
			<section
				data-testid="scene-practice"
				data-problem={scene.problemCallId}
				className="flex min-h-0 flex-col overflow-hidden text-foreground"
				style={{ height: "min(48rem, calc(100dvh / var(--lh-ui-scale, 1) - 10rem))" }}
			>
				{!conclusion && <div className="max-h-[42%] shrink-0 overflow-y-auto border-b px-4 py-3">
					<SceneHeader spec={scene.spec} goalsDone={scene.goalsDone} />
					{!languageReady && <p role="status" className="mt-2 text-xs text-muted-foreground">{t("lang.loadingSessionLanguage")}</p>}
				</div>}
				{!conclusion && <div className="flex shrink-0 flex-wrap gap-x-4 gap-y-1 border-b px-4 text-xs text-muted-foreground">
						<label className="flex min-h-11 cursor-pointer items-center gap-2">
							<input type="checkbox" checked={autoRead} className="size-4 accent-primary" onChange={(event) => {
								setAutoRead(event.target.checked);
								if (!event.target.checked) stopAudio();
							}} />{t("lang.scene.autoRead")}
						</label>
						<label className="flex min-h-11 cursor-pointer items-center gap-2">
							<input type="checkbox" checked={listenOnly} onChange={(event) => setListenOnly(event.target.checked)}
								className="size-4 accent-primary" />{t("lang.scene.listenOnly")}
						</label>
				</div>}
				<div ref={(element) => { scrollRef.current = element; setScrollElement(element); }} data-dock-scroll-area="" data-testid="scene-scroll"
					className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-4">
					{conclusion ? <SceneRecap {...conclusion}
						learnerLines={scene.lines.filter((line) => line.role === "learner").map((line) => line.text)} /> : <>
					<ol aria-label={t("lang.scene.title")} aria-live="polite" className="space-y-2">
						{lines.map((line, index) => <SceneLineRow
							key={`${index}-${line.role}`}
							line={line} cast={scene.spec.cast} lang={lang} listenOnly={listenOnly}
							active={activeLine === index && speech.isSpeaking} loading={speech.playback === "loading"}
							onPlay={(speed) => { stopAudio(); void playLine(line, index, speed); }} onStop={stopAudio}
						/>)}
					</ol>
					{sending && <p role="status" className="flex items-center gap-2 px-3 text-sm text-muted-foreground">
						<LoaderCircleIcon aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />
						{t("lang.scene.waiting")}
					</p>}
					{sendError && <div role="alert" className="space-y-2 px-3 text-sm">
						<p className="text-destructive">{t("lang.scene.sendFailed")} {sendError}</p>
						<Button type="button" variant="outline" disabled={sending || disabled}
							onClick={() => void deliver(pending!)} className="min-h-11">{t("lang.scene.retry")}</Button>
					</div>}
					{speech.fallback && <p role="status" className="px-3 text-xs text-muted-foreground">{t("lang.scene.browserVoice")}</p>}
					{audioError && <p role="alert" className="px-3 text-sm text-destructive">{t("lang.scene.audioFailed")} {audioError}</p>}
					<SceneCoachNotes notes={coachNotes} busy={coachBusy} />
					</>}
				</div>
				{!conclusion && <div
					className="max-h-[48%] shrink-0 overflow-y-auto border-t bg-background px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
					{scene.finished || ending || scene.concluded || endError ? <div role="status" className="space-y-2 py-3 text-sm">
						{scene.finished && <p>{t("lang.scene.goalsComplete")}</p>}
						{!scene.concluded && !endError && <p className="text-muted-foreground">{t("lang.scene.ending")}</p>}
						{endError && <div className="space-y-2">
							<p role="alert" className="text-destructive">{t("lang.scene.endFailed")} {endError}</p>
							<Button type="button" variant="outline" onClick={() => void end()} className="min-h-11">
								{t("lang.scene.end")}
							</Button>
						</div>}
					</div> : <>
						<SceneComposer lang={lang} disabled={inactive} onSend={send} onRecordingChange={recordingChanged} />
						<div className="mt-1 flex flex-wrap items-start justify-between gap-2">
							<div className="min-w-0 flex-1">
								<SceneCoachInput lang={native} disabled={inactive || recording} onCoach={onCoach} />
							</div>
							<Button type="button" variant="ghost" disabled={disabled || sending || ending || recording || coachBusy}
								className="min-h-11 text-muted-foreground"
								onClick={() => { stopAudio(); void end(); }}>{t("lang.scene.end")}</Button>
						</div>
					</>}
				</div>}
			</section>
		</SceneVoicesProvider>
	);
}
