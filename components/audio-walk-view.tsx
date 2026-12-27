"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import {
	CheckIcon,
	ChevronLeftIcon,
	ChevronRightIcon,
	CompassIcon,
	HeadphonesIcon,
	LoaderCircleIcon,
	MicIcon,
	MicOffIcon,
	PauseIcon,
	PlayIcon,
	RefreshCwIcon,
	SendIcon,
	SquareIcon,
	Volume2Icon,
} from "lucide-react";
import {
	assignWalkHostVoices,
	formatMathForSpeech,
	formatWalkVoiceLabel,
	repairMathForDisplay,
	WALK_HOSTS,
	type WalkCheckpointEvaluation,
	type WalkCheckpointSegment,
	type WalkEpisode,
	type WalkHostId,
	type WalkLocale,
	type WalkSegment,
	type WalkVoiceDescriptor,
} from "@/src/core";
import { useI18n } from "@/lib/i18n";
import { TopBar } from "@/components/top-bar";
import { MessageResponse } from "@/components/ai-elements/message";
import { splitIntoSpeakableSentences, usePrefetchSpeech } from "@/components/speech/prefetch-queue";
import { transcribeAudio } from "@/components/speech/recognize";
import { isMicrophoneUnavailable, isSpeechCancelled, useSpeech } from "@/components/speech/use-speech";

interface CheckpointProgress {
	attempt: number;
	completed: boolean;
	lastReply: string;
	evaluation: WalkCheckpointEvaluation | null;
	loggedNodeIds: string[];
	grade: number | null;
}

async function readWalkResponse<T>(response: Response): Promise<T> {
	const text = await response.text();
	if (!response.ok) {
		let reason = text || `HTTP ${response.status}`;
		try {
			const payload = JSON.parse(text) as { error?: string };
			if (payload.error) reason = payload.error;
		} catch { /* Preserve a plain-text HTTP error. */ }
		throw new Error(reason);
	}
	return JSON.parse(text) as T;
}

const COPY = {
	"zh-CN": {
		pageTitle: "边听边答",
		subtitle: "用一问一答的对谈方式帮你串起容易忘的知识点和新读的资料，不用一直盯屏幕，答对的点会自动记为已掌握。",
		loadingRoute: "正在准备今天的对谈内容…",
		loadFailed: "暂时加载不到内容，请检查本地服务后重试。",
		retry: "重新加载",
		rebuildRoute: "换一组内容",
		rebuilding: "准备中…",
		viewGraph: "回到图谱",
		playWalk: "开始播放",
		pauseWalk: "暂停",
		resumeWalk: "继续播放",
		prevStop: "上一条",
		nextStop: "下一条",
		replayTurn: "重听这一段",
		autoMicOn: "自动录音：开",
		autoMicOff: "自动录音：关",
		speedLabel: "语速",
		hostAVoice: "讲解声音",
		hostBVoice: "搭档声音",
		routeSummary: (controls: number, due: number, unverified: number, lit: number) =>
			`共 ${controls} 道思考题 · ${due} 条待复习链 · ${unverified} 份新资料 · 已答通 ${lit} 个知识点`,
		unverifiedBadge: "来自资料·待确认",
		chainBadge: "复习巩固",
		checkpointHeading: (n: number) => `第 ${n} 题 · 停下来想一想`,
		dialogueLegLabel: (idx: number, total: number) => `第 ${idx} / ${total} 段`,
		recordAnswer: "按住或点击开口回答",
		stopAndSubmit: "说完了，提交",
		startingMic: "正在打开麦克风…",
		transcribing: "正在转成文字…",
		evaluating: "正在听取你的思路…",
		micFallbackNotice: "当前没有开启麦克风权限，可以直接在下方打字回答。",
		sttFailedNotice: "语音转文字暂时没成功，可以直接打字继续。",
		typePlaceholder: "说说你的想法，或者直接打字回答…",
		submitTyped: "提交回答",
		askScaffold: "给点提示",
		revealAndAdvance: "听讲解并继续",
		attemptBadge: (n: number) => `第 ${n} 次回答`,
		litGraphBadge: (count: number) => `已在图谱标为掌握（${count} 项）`,
		rescheduledBadge: "已记下待后续再复习",
		routeTableCaption: "本次对谈目录",
		colControl: "#",
		colSegment: "内容摘要",
		colState: "状态",
		stateCurrent: "正在听",
		stateMastered: "已答通",
		stateRevealed: "待再看",
		stateVisited: "已听过",
		stateUpcoming: "未开始",
		browserSpeechNotice: "本地语音服务未开启，已改用浏览器自带语音朗读。",
	},
	en: {
		pageTitle: "Hands-Free Audio Walk",
		subtitle: "A two-host audio route built from your due FSRS reasoning chains and unverified library readings. Reason out loud at each control point to light up propositions on your map.",
		loadingRoute: "Planning today's Audio Walk route…",
		loadFailed: "Could not build the Audio Walk episode. Check that the server is reachable and retry.",
		retry: "Retry",
		rebuildRoute: "New Route",
		rebuilding: "Planning…",
		viewGraph: "Open Map",
		playWalk: "Start Walk",
		pauseWalk: "Pause Walk",
		resumeWalk: "Resume Walk",
		prevStop: "Previous",
		nextStop: "Next",
		replayTurn: "Replay Segment",
		autoMicOn: "Auto-Mic: On",
		autoMicOff: "Auto-Mic: Off",
		speedLabel: "Pace",
		hostAVoice: "Host A Voice",
		hostBVoice: "Host B Voice",
		routeSummary: (controls: number, due: number, unverified: number, lit: number) =>
			`${controls} checkpoints · ${due} due chains · ${unverified} unverified sources · ${lit} propositions lit`,
		unverifiedBadge: "External Material · [unverified source]",
		chainBadge: "FSRS Reasoning Control",
		checkpointHeading: (n: number) => `Control ${n} · Reasoning Check`,
		dialogueLegLabel: (idx: number, total: number) => `Route Leg ${idx} of ${total}`,
		recordAnswer: "Speak Answer",
		stopAndSubmit: "Finish & Submit",
		startingMic: "Opening microphone…",
		transcribing: "Transcribing locally…",
		evaluating: "Hosts are checking your reasoning…",
		micFallbackNotice: "Microphone access is unavailable; switched seamlessly to typed input.",
		sttFailedNotice: "Local speech-to-text could not transcribe that clip; type your answer below to continue.",
		typePlaceholder: "Explain how the premises connect, or type here anytime…",
		submitTyped: "Send Reply",
		askScaffold: "Give Me a Hint",
		revealAndAdvance: "Hear Explanation & Continue",
		attemptBadge: (n: number) => `Attempt ${n}`,
		litGraphBadge: (count: number) => `Lit ${count} proposition${count === 1 ? "" : "s"} in graph`,
		rescheduledBadge: "Logged for re-study (not marked mastered)",
		routeTableCaption: "Orienteering Route Controls",
		colControl: "#",
		colSegment: "Route Leg & Control",
		colState: "State",
		stateCurrent: "Current",
		stateMastered: "Lit",
		stateRevealed: "Review",
		stateVisited: "Heard",
		stateUpcoming: "Ahead",
		browserSpeechNotice: "Local TTS engine offline; speaking via browser voice synthesis.",
	},
} as const;

function ControlGlyph({ kind, status }: {
	kind: "dialogue" | "checkpoint";
	status: "current" | "mastered" | "revealed" | "visited" | "upcoming";
}) {
	if (status === "mastered") {
		return (
			<svg viewBox="0 0 20 20" className="size-4 shrink-0" aria-hidden="true">
				<circle cx="10" cy="10" r="8" fill="none" stroke="var(--lh-success)" strokeWidth="1.75" />
				<path d="M6.5 10.2l2.3 2.3 4.8-5" fill="none" stroke="var(--lh-success)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
			</svg>
		);
	}
	if (kind === "checkpoint") {
		const stroke = status === "current"
			? "var(--lh-course)"
			: status === "revealed"
				? "var(--lh-contour)"
				: "var(--muted-foreground)";
		return (
			<svg viewBox="0 0 20 20" className="size-4 shrink-0" aria-hidden="true">
				<circle
					cx="10"
					cy="10"
					r="8"
					fill="none"
					stroke={stroke}
					strokeWidth="1.6"
					strokeDasharray={status === "upcoming" ? "2.5 2" : undefined}
				/>
				<circle cx="10" cy="10" r="4.2" fill="none" stroke={stroke} strokeWidth="1.4" />
			</svg>
		);
	}
	const stroke = status === "current" ? "var(--lh-course)" : "var(--muted-foreground)";
	return (
		<svg viewBox="0 0 20 20" className="size-4 shrink-0" aria-hidden="true">
			<circle
				cx="10"
				cy="10"
				r="5.5"
				fill={status === "visited" ? "var(--border)" : "none"}
				stroke={stroke}
				strokeWidth="1.5"
				strokeDasharray={status === "upcoming" ? "2 2" : undefined}
			/>
		</svg>
	);
}

const INLINE_WALK_MATH_COMPONENTS = {
	p: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
};

function WalkMathText({ text, className }: { text: string; className?: string }) {
	const repaired = repairMathForDisplay(text);
	if (!/[$\\]/.test(repaired)) {
		return <span className={className}>{repaired}</span>;
	}
	return (
		<span className={className}>
			<MessageResponse
				mode="static"
				components={INLINE_WALK_MATH_COMPONENTS}
				className="inline !size-auto !text-[length:inherit] !leading-[inherit] [&_.katex]:text-[0.95em]"
			>
				{repaired}
			</MessageResponse>
		</span>
	);
}

function segmentSpeechLocale(lang: string, fallback: WalkLocale): WalkLocale {
	if (lang.toLowerCase().startsWith("zh")) return "zh-CN";
	if (lang.toLowerCase().startsWith("en")) return "en";
	return fallback;
}

function segmentSpokenText(seg: WalkSegment, fallbackLocale: WalkLocale): string {
	const raw = seg.kind === "checkpoint" ? seg.question : seg.text;
	return formatMathForSpeech(raw, segmentSpeechLocale(seg.lang, fallbackLocale));
}

export function AudioWalkView({ routeKey }: { routeKey?: string } = {}) {
	const { locale } = useI18n();
	const walkLocale: WalkLocale = locale === "zh-CN" ? "zh-CN" : "en";
	const copy = COPY[walkLocale];

	const prefetchSpeech = usePrefetchSpeech();
	const speech = useSpeech();

	const [episode, setEpisode] = useState<WalkEpisode | null>(null);
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [currentIndex, setCurrentIndex] = useState(0);
	const [visitedIds, setVisitedIds] = useState<Set<string>>(() => new Set());
	const [checkpointMap, setCheckpointMap] = useState<Record<string, CheckpointProgress>>({});
	const [litNodeIds, setLitNodeIds] = useState<Set<string>>(() => new Set());
	const [chatId, setChatId] = useState<string | null>(null);

	const [autoWalk, setAutoWalk] = useState(false);
	const [autoMic, setAutoMic] = useState(true);
	const [micBlocked, setMicBlocked] = useState<string | null>(null);
	const [sttError, setSttError] = useState<string | null>(null);
	const [speechError, setSpeechError] = useState<string | null>(null);
	const [isTranscribing, setIsTranscribing] = useState(false);
	const [isEvaluating, setIsEvaluating] = useState(false);
	const [typedDraft, setTypedDraft] = useState("");
	const [speed, setSpeed] = useState<number>(1);

	const [availableVoices, setAvailableVoices] = useState<WalkVoiceDescriptor[]>([]);
	const [voiceOverrides, setVoiceOverrides] = useState<Partial<Record<WalkHostId, string>>>({});

	const inputRef = useRef<HTMLTextAreaElement | null>(null);
	const autoWalkRef = useRef(autoWalk);
	autoWalkRef.current = autoWalk;
	const autoMicRef = useRef(autoMic);
	autoMicRef.current = autoMic;
	const micBlockedRef = useRef(Boolean(micBlocked));
	micBlockedRef.current = Boolean(micBlocked);
	const runTokenRef = useRef(0);

	const speechLang = episode?.speechLang ?? (walkLocale === "zh-CN" ? "zh" : "en");
	const hostVoices = useMemo(
		() => assignWalkHostVoices(availableVoices, speechLang, voiceOverrides),
		[availableVoices, speechLang, voiceOverrides],
	);

	const matchingVoices = useMemo(() => {
		return availableVoices.filter(
			(v) => v.custom || v.lang.some((tag) => tag.toLowerCase().split("-")[0] === speechLang),
		);
	}, [availableVoices, speechLang]);

	useEffect(() => {
		const controller = new AbortController();
		void fetch("/api/speech/voices", { signal: controller.signal })
			.then(async (res) => {
				if (!res.ok) {
					const text = await res.text().catch(() => "");
					let detail = text.trim() || `HTTP ${res.status}`;
					try {
						const payload = JSON.parse(text) as { detail?: string; error?: string };
						if (payload.detail || payload.error) detail = payload.detail ?? payload.error!;
					} catch { /* plain text response */ }
					throw new Error(detail);
				}
				const list = (await res.json()) as WalkVoiceDescriptor[];
				if (Array.isArray(list)) setAvailableVoices(list);
			})
			.catch((err: unknown) => {
				if (controller.signal.aborted) return;
				setSpeechError(err instanceof Error ? err.message : String(err));
			});
		return () => controller.abort();
	}, []);

	const loadEpisode = useCallback(async (targetLocale: WalkLocale, fast = false) => {
		runTokenRef.current++;
		setAutoWalk(false);
		prefetchSpeech.stopSpeaking();
		speech.cancelRecording();
		setLoading(true);
		setLoadError(null);
		try {
			const routeIds = routeKey ? JSON.parse(sessionStorage.getItem(`lh:graph-walk:${routeKey}`) ?? "[]") : undefined;
			const res = await fetch("/api/walk", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "plan", locale: targetLocale, routeIds, ...(fast ? { fast: true } : {}) }),
			});
			const payload = await readWalkResponse<{ episode: WalkEpisode }>(res);
			setEpisode(payload.episode);
			setCurrentIndex(0);
			setVisitedIds(new Set());
			setCheckpointMap({});
			setLitNodeIds(new Set());
			setChatId(null);
			setTypedDraft("");
			setSttError(null);
			setSpeechError(null);
		} catch (error) {
			setLoadError(error instanceof Error ? error.message : String(error));
		} finally {
			setLoading(false);
		}
	}, [prefetchSpeech, speech, routeKey]);

	const initialLocaleRef = useRef(walkLocale);
	useEffect(() => {
		void loadEpisode(initialLocaleRef.current, true);
	}, []);

	const segments = episode?.segments ?? [];
	const currentSegment = segments[currentIndex] ?? null;
	const checkpointCount = useMemo(
		() => segments.filter((s) => s.kind === "checkpoint").length,
		[segments],
	);

	const warmNextSegment = useCallback((fromIdx: number, activeEpisode: WalkEpisode) => {
		const nextSeg = activeEpisode.segments[fromIdx + 1];
		if (!nextSeg) return;
		const firstSentence = splitIntoSpeakableSentences(segmentSpokenText(nextSeg, walkLocale), nextSeg.lang)[0];
		if (!firstSentence) return;
		prefetchSpeech.prefetch(firstSentence, {
			lang: nextSeg.lang,
			voice: hostVoices[nextSeg.speaker],
			speed,
		});
	}, [hostVoices, prefetchSpeech, speed, walkLocale]);

	const startHandsFreeRef = useRef<(checkpoint: WalkCheckpointSegment) => Promise<void>>(async () => {});

	const submitCheckpointReply = useCallback(async (
		checkpoint: WalkCheckpointSegment,
		replyText: string,
		via: "speech" | "typed",
		forceReveal = false,
	) => {
		if (!episode) return;
		const existing = checkpointMap[checkpoint.id];
		const attempt = existing ? existing.attempt : 1;
		setIsEvaluating(true);
		setLoadError(null);
		setSttError(null);
		const token = ++runTokenRef.current;

		try {
			const res = await fetch("/api/walk", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "respond",
					episodeTitle: episode.title,
					locale: walkLocale,
					chatId,
					checkpoint,
					replyText,
					via,
					attempt,
					forceReveal,
				}),
			});
			const result = await readWalkResponse<{
				evaluation: WalkCheckpointEvaluation;
				chatId: string | null;
				loggedNodeIds: string[];
				grade: number | null;
			}>(res);
			if (result.chatId) setChatId(result.chatId);
			if (result.loggedNodeIds.length > 0 && (result.grade ?? 0) >= 2) {
				setLitNodeIds((prev) => {
					const next = new Set(prev);
					for (const id of result.loggedNodeIds) next.add(id);
					return next;
				});
			}

			const completed = result.evaluation.shouldAdvance;
			setCheckpointMap((prev) => ({
				...prev,
				[checkpoint.id]: {
					attempt: completed ? attempt : attempt + 1,
					completed,
					lastReply: replyText,
					evaluation: result.evaluation,
					loggedNodeIds: result.loggedNodeIds,
					grade: result.grade,
				},
			}));
			if (completed) {
				setVisitedIds((prev) => new Set(prev).add(checkpoint.id));
				setTypedDraft("");
			}
			setIsEvaluating(false);

			if (token !== runTokenRef.current) return;
			try {
				await prefetchSpeech.speak(
					formatMathForSpeech(result.evaluation.hostReply, segmentSpeechLocale(checkpoint.lang, walkLocale)),
					{
						lang: checkpoint.lang,
						voice: hostVoices[result.evaluation.hostSpeaker],
						speed,
					},
				);
			} catch (err) {
				if (!isSpeechCancelled(err)) {
					setSpeechError(err instanceof Error ? err.message : String(err));
				}
			}

			if (token !== runTokenRef.current) return;
			if (completed && autoWalkRef.current) {
				setCurrentIndex((idx) => (idx + 1 < episode.segments.length ? idx + 1 : idx));
			} else if (!completed && autoWalkRef.current && autoMicRef.current && !micBlockedRef.current) {
				// Open mic again for attempt 2 after speaking the Socratic scaffold!
				void startHandsFreeRef.current(checkpoint);
			}
		} catch (error) {
			if (token === runTokenRef.current) setLoadError(error instanceof Error ? error.message : String(error));
			setIsEvaluating(false);
		}
	}, [chatId, checkpointMap, episode, hostVoices, prefetchSpeech, speed, walkLocale]);

	const startHandsFreeRecording = useCallback(async (checkpoint: WalkCheckpointSegment) => {
		setSttError(null);
		try {
			const blob = await speech.record();
			setIsTranscribing(true);
			try {
				const transcript = await transcribeAudio(blob, checkpoint.lang);
				setIsTranscribing(false);
				const spoken = transcript.text.trim();
				if (!spoken) {
					setSttError(walkLocale === "zh-CN" ? "未识别到语音内容" : "Empty transcript");
					inputRef.current?.focus();
					return;
				}
				setTypedDraft(spoken);
				await submitCheckpointReply(checkpoint, spoken, "speech", false);
			} catch (err) {
				setIsTranscribing(false);
				setSttError(err instanceof Error ? err.message : String(err));
				inputRef.current?.focus();
			}
		} catch (err) {
			if (isSpeechCancelled(err)) return;
			const reason = err instanceof Error ? err.message : String(err);
			if (isMicrophoneUnavailable(err)) {
				setMicBlocked(reason);
				inputRef.current?.focus();
			} else {
				setSttError(reason);
			}
		}
	}, [speech, submitCheckpointReply, walkLocale]);
	startHandsFreeRef.current = startHandsFreeRecording;

	const speakSegmentAtIndex = useCallback(async (index: number, activeEpisode: WalkEpisode, continueChain: boolean) => {
		const seg = activeEpisode.segments[index];
		if (!seg) {
			setAutoWalk(false);
			return;
		}
		const token = ++runTokenRef.current;
		warmNextSegment(index, activeEpisode);

		try {
			await prefetchSpeech.speak(segmentSpokenText(seg, walkLocale), {
				lang: seg.lang,
				voice: hostVoices[seg.speaker],
				speed,
			});
		} catch (err) {
			if (isSpeechCancelled(err)) return;
			setSpeechError(err instanceof Error ? err.message : String(err));
		}
		if (token !== runTokenRef.current) return;

		if (seg.kind === "dialogue") {
			setVisitedIds((prev) => new Set(prev).add(seg.id));
			if (continueChain && autoWalkRef.current) {
				if (index + 1 < activeEpisode.segments.length) {
					setCurrentIndex(index + 1);
				} else {
					setAutoWalk(false);
				}
			}
			return;
		}

		// Interactive checkpoint reached: open mic automatically when hands-free is active and checkpoint not yet completed.
		const state = checkpointMap[seg.id];
		if (continueChain && autoWalkRef.current && !state?.completed) {
			if (autoMicRef.current && !micBlockedRef.current) {
				void startHandsFreeRecording(seg);
			} else {
				inputRef.current?.focus();
			}
		} else if (continueChain && autoWalkRef.current && state?.completed) {
			if (index + 1 < activeEpisode.segments.length) {
				setCurrentIndex(index + 1);
			} else {
				setAutoWalk(false);
			}
		}
	}, [checkpointMap, hostVoices, prefetchSpeech, speed, startHandsFreeRecording, walkLocale, warmNextSegment]);

	// Drive continuous playback whenever `currentIndex` advances during `autoWalk`.
	useEffect(() => {
		if (!autoWalk || !episode) return;
		void speakSegmentAtIndex(currentIndex, episode, true);
	}, [autoWalk, currentIndex, episode]);

	const toggleWalkPlayback = () => {
		if (!episode || !currentSegment) return;
		if (autoWalk || prefetchSpeech.isSpeaking) {
			runTokenRef.current++;
			setAutoWalk(false);
			prefetchSpeech.stopSpeaking();
			return;
		}
		setAutoWalk(true);
	};

	const jumpToSegment = (index: number) => {
		if (!episode || index < 0 || index >= episode.segments.length) return;
		runTokenRef.current++;
		prefetchSpeech.stopSpeaking();
		speech.cancelRecording();
		setCurrentIndex(index);
	};

	const handleMicButtonClick = () => {
		if (!currentSegment || currentSegment.kind !== "checkpoint") return;
		if (speech.isRecording || speech.isStartingRecording) {
			speech.stopRecording();
			return;
		}
		prefetchSpeech.stopSpeaking();
		void startHandsFreeRecording(currentSegment);
	};

	const handleTypedSubmit = () => {
		if (!currentSegment || currentSegment.kind !== "checkpoint") return;
		const clean = typedDraft.trim();
		if (!clean || isEvaluating || isTranscribing) return;
		prefetchSpeech.stopSpeaking();
		speech.cancelRecording();
		void submitCheckpointReply(currentSegment, clean, "typed", false);
	};

	const handleScaffoldOrReveal = () => {
		if (!currentSegment || currentSegment.kind !== "checkpoint") return;
		const prog = checkpointMap[currentSegment.id];
		const attempt = prog?.attempt ?? 1;
		prefetchSpeech.stopSpeaking();
		speech.cancelRecording();
		if (attempt <= 1) {
			void submitCheckpointReply(currentSegment, walkLocale === "zh-CN" ? "提示" : "hint", "typed", false);
		} else {
			void submitCheckpointReply(currentSegment, "", "typed", true);
		}
	};

	const segmentStatus = (seg: WalkSegment, idx: number): "current" | "mastered" | "revealed" | "visited" | "upcoming" => {
		if (idx === currentIndex) return "current";
		if (seg.kind === "checkpoint") {
			const prog = checkpointMap[seg.id];
			if (prog?.completed) {
				return (prog.grade ?? 0) >= 2 ? "mastered" : "revealed";
			}
			return "upcoming";
		}
		return visitedIds.has(seg.id) ? "visited" : "upcoming";
	};

	const currentCheckpointProgress = currentSegment?.kind === "checkpoint"
		? checkpointMap[currentSegment.id]
		: undefined;

	const currentHostSpec = currentSegment
		? WALK_HOSTS.find((h) => h.id === currentSegment.speaker) ?? WALK_HOSTS[0]
		: WALK_HOSTS[0];

	return (
		<main className="flex h-dvh min-w-0 flex-col bg-background text-foreground" data-testid="audio-walk-page">
			<TopBar>
				<div className="flex min-w-0 flex-1 items-center justify-between gap-2">
					<h1 className="truncate font-title text-base font-semibold sm:text-lg">{copy.pageTitle}</h1>
					<div className="flex shrink-0 items-center gap-2">
						<Link href="/" className="lh-button inline-flex min-h-10 items-center gap-1.5 text-sm">
							<CompassIcon className="size-4" />
							<span>{copy.viewGraph}</span>
						</Link>
						<button
							type="button"
							className="lh-button inline-flex min-h-10 items-center gap-1.5 text-sm"
							disabled={loading}
							onClick={() => void loadEpisode(walkLocale)}
							data-testid="walk-rebuild-button"
						>
							<RefreshCwIcon className={`size-4 ${loading ? "animate-spin" : ""}`} />
							<span className="hidden sm:inline">{loading ? copy.rebuilding : copy.rebuildRoute}</span>
						</button>
					</div>
				</div>
			</TopBar>

			{loadError && episode && currentSegment && (
				<p role="alert" className="border-b border-border px-5 py-2 text-sm text-destructive">{loadError}</p>
			)}

			{loading ? (
				<div className="flex flex-1 items-center justify-center p-6">
					<p role="status" className="inline-flex items-center gap-2.5 text-sm text-muted-foreground">
						<LoaderCircleIcon className="size-4 animate-spin" />
						<span>{copy.loadingRoute}</span>
					</p>
				</div>
			) : !episode || !currentSegment ? (
				<div className="mx-auto flex max-w-xl flex-1 flex-col items-start justify-center gap-4 px-5 py-8">
					<p role="alert" className="text-sm leading-relaxed text-destructive">{loadError ?? copy.loadFailed}</p>
					<button type="button" className="lh-button min-h-12 px-5" onClick={() => void loadEpisode(walkLocale)}>
						{copy.retry}
					</button>
				</div>
			) : (
				<div
					className="flex min-h-0 flex-1 flex-col lg:grid lg:grid-cols-[minmax(0,1fr)_24rem] lg:grid-rows-[minmax(0,1fr)_auto]"
					data-testid="walk-layout"
				>
					<div
						className="min-h-0 flex-1 overflow-y-auto lg:contents"
						data-testid="walk-mobile-scroll"
					>
						{/* Primary Radio Stage & Interactive Checkpoint Column */}
						<div className="px-4 py-5 pb-6 sm:px-8 sm:py-8 lg:col-start-1 lg:row-start-1 lg:min-h-0 lg:overflow-y-auto">
							<div className="mx-auto max-w-[68ch] space-y-6">
								{/* Episode Heading & Honest Route Metadata */}
								<header className="space-y-2 border-b border-border pb-5">
									<h2 className="text-xl font-semibold leading-snug sm:text-2xl" data-testid="walk-episode-title">
										<WalkMathText text={episode.title} />
									</h2>
									<p className="text-sm leading-relaxed text-muted-foreground">{copy.subtitle}</p>
									<p className="pt-1 text-xs tabular-nums text-muted-foreground" data-testid="walk-route-summary">
										{copy.routeSummary(checkpointCount, episode.dueChainCount, episode.unverifiedSourceCount, litNodeIds.size)}
									</p>

									{/* Voice & Pace Selector Strip */}
									<div className="flex flex-wrap items-center gap-2 pt-2 text-xs">
										<div className="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1.5">
											<span className="text-muted-foreground">{copy.speedLabel}</span>
											{[0.85, 1, 1.2].map((rate) => (
												<button
													key={rate}
													type="button"
													aria-pressed={speed === rate}
													onClick={() => setSpeed(rate)}
													className={`min-h-8 rounded px-2 py-0.5 tabular-nums transition-colors ${
														speed === rate
															? "bg-[var(--lh-course-surface)] font-semibold text-[var(--lh-course-ink)]"
															: "text-muted-foreground hover:text-foreground"
													}`}
												>
													{rate}×
												</button>
											))}
										</div>
										{matchingVoices.length >= 2 && (
											<>
												<label className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-muted-foreground">
													<span className="shrink-0">{copy.hostAVoice}</span>
													<select
														value={hostVoices.hostA}
														onChange={(e) => setVoiceOverrides((prev) => ({ ...prev, hostA: e.target.value }))}
														className="min-w-0 max-w-36 bg-transparent text-foreground focus:outline-none sm:max-w-32"
														aria-label={copy.hostAVoice}
													>
														{matchingVoices.map((v) => (
															<option key={v.id} value={v.id}>{formatWalkVoiceLabel(v.id, availableVoices, walkLocale)}</option>
														))}
													</select>
												</label>
												<label className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-muted-foreground">
													<span className="shrink-0">{copy.hostBVoice}</span>
													<select
														value={hostVoices.hostB}
														onChange={(e) => setVoiceOverrides((prev) => ({ ...prev, hostB: e.target.value }))}
														className="min-w-0 max-w-36 bg-transparent text-foreground focus:outline-none sm:max-w-32"
														aria-label={copy.hostBVoice}
													>
														{matchingVoices.map((v) => (
															<option key={v.id} value={v.id}>{formatWalkVoiceLabel(v.id, availableVoices, walkLocale)}</option>
														))}
													</select>
												</label>
											</>
										)}
									</div>
								</header>

								{/* Active Segment Presentation */}
								<section className="space-y-4" aria-live="polite" data-testid="walk-active-segment">
									<div className="flex flex-wrap items-center justify-between gap-2">
										<div className="inline-flex items-center gap-2">
											<ControlGlyph kind={currentSegment.kind} status="current" />
											<span className="lh-phase-chip inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-semibold">
												<HeadphonesIcon className="size-3.5" />
												<span>{currentHostSpec.label[walkLocale]}</span>
											</span>
											<span className="text-xs tabular-nums text-muted-foreground">
												{formatWalkVoiceLabel(hostVoices[currentSegment.speaker], availableVoices, walkLocale)}
											</span>
										</div>
										<span className="text-xs tabular-nums text-muted-foreground">
											{copy.dialogueLegLabel(currentIndex + 1, segments.length)}
										</span>
									</div>

									{(currentSegment.kind === "dialogue" && currentSegment.unverifiedSource) ||
									(currentSegment.kind === "checkpoint" && currentSegment.sourceRef?.unverified) ? (
										<p className="inline-block rounded border border-border bg-muted px-2.5 py-1 text-xs font-medium text-muted-foreground">
											{copy.unverifiedBadge}
										</p>
									) : currentSegment.kind === "checkpoint" && currentSegment.targetNodeIds.length > 0 ? (
										<p className="inline-block rounded border border-border bg-muted px-2.5 py-1 text-xs font-medium text-muted-foreground">
											{copy.chainBadge}
										</p>
									) : null}

									{currentSegment.kind === "dialogue" ? (
										<div className="space-y-4 pt-1">
											<div
												lang={currentSegment.lang}
												className="lh-prose text-lg leading-relaxed text-foreground sm:text-xl sm:leading-8"
												data-testid="walk-dialogue-text"
											>
												<WalkMathText text={currentSegment.text} />
											</div>
											<div className="pt-1">
												<button
													type="button"
													className="lh-button inline-flex min-h-12 items-center gap-2 px-4 text-sm"
													onClick={() => {
														runTokenRef.current++;
														setAutoWalk(false);
														void prefetchSpeech.speak(segmentSpokenText(currentSegment, walkLocale), {
															lang: currentSegment.lang,
															voice: hostVoices[currentSegment.speaker],
															speed,
														}).catch((err: unknown) => {
															if (!isSpeechCancelled(err)) setSpeechError(err instanceof Error ? err.message : String(err));
														});
													}}
												>
													<Volume2Icon className="size-4" />
													<span>{copy.replayTurn}</span>
												</button>
											</div>
										</div>
									) : (
										<div className="space-y-5 border-t border-border pt-5" data-testid="walk-checkpoint-panel">
											<div className="flex flex-wrap items-center justify-between gap-2">
												<h3 className="text-lg font-semibold text-foreground">
													{copy.checkpointHeading(currentSegment.controlNumber)}
												</h3>
												<span className="text-xs tabular-nums text-muted-foreground">
													{copy.attemptBadge(currentCheckpointProgress?.attempt ?? 1)}
												</span>
											</div>

											<div
												lang={currentSegment.lang}
												className="lh-prose text-lg leading-relaxed text-foreground sm:text-xl sm:leading-8"
												data-testid="walk-checkpoint-question"
											>
												<WalkMathText text={currentSegment.question} />
											</div>

											{/* Host Feedback / Scaffold / Graph Illumination Banner */}
											{currentCheckpointProgress?.evaluation && (
												<div
													className="space-y-2 rounded-md border border-border bg-muted/40 p-4"
													data-testid="walk-checkpoint-feedback"
												>
													<div className="flex flex-wrap items-center justify-between gap-2 text-xs">
														<span className="font-semibold text-foreground">
															{WALK_HOSTS.find((h) => h.id === currentCheckpointProgress.evaluation!.hostSpeaker)?.label[walkLocale]}
														</span>
														{currentCheckpointProgress.completed && (
															currentCheckpointProgress.loggedNodeIds.length > 0 && (currentCheckpointProgress.grade ?? 0) >= 2 ? (
																<span
																	className="inline-flex items-center gap-1 font-semibold text-[var(--lh-success)]"
																	data-testid="walk-lit-badge"
																>
																	<CheckIcon className="size-3.5" />
																	<span>{copy.litGraphBadge(currentCheckpointProgress.loggedNodeIds.length)}</span>
																</span>
															) : currentCheckpointProgress.evaluation.verdict === "advance_with_reveal" ? (
																<span className="text-muted-foreground">{copy.rescheduledBadge}</span>
															) : null
														)}
													</div>
													<div className="lh-prose text-base leading-relaxed text-foreground">
														<WalkMathText text={currentCheckpointProgress.evaluation.hostReply} />
													</div>
												</div>
											)}

											{/* Large >=48px Hands-Free Voice Action + Seamless Typed Fallback */}
											<div className="space-y-3 pt-1">
												<div className="flex flex-wrap items-center gap-3">
													{!micBlocked && (
														<button
															type="button"
															disabled={isTranscribing || isEvaluating}
															onClick={handleMicButtonClick}
															aria-pressed={speech.isRecording}
															data-testid="walk-mic-button"
															className={`lh-button inline-flex min-h-12 flex-1 items-center justify-center gap-2.5 px-5 text-base font-medium sm:flex-none ${
																speech.isRecording ? "" : "lh-button-primary"
															}`}
														>
															{speech.isStartingRecording ? (
																<>
																	<LoaderCircleIcon className="size-5 animate-spin" />
																	<span>{copy.startingMic}</span>
																</>
															) : speech.isRecording ? (
																<>
																	<SquareIcon className="size-5 text-destructive" />
																	<span>{copy.stopAndSubmit}</span>
																</>
															) : (
																<>
																	<MicIcon className="size-5" />
																	<span>{copy.recordAnswer}</span>
																</>
															)}
														</button>
													)}

													<button
														type="button"
														disabled={isTranscribing || isEvaluating}
														onClick={() => {
															runTokenRef.current++;
															setAutoWalk(false);
															void prefetchSpeech.speak(segmentSpokenText(currentSegment, walkLocale), {
																lang: currentSegment.lang,
																voice: hostVoices[currentSegment.speaker],
																speed,
															}).catch((err: unknown) => {
																if (!isSpeechCancelled(err)) setSpeechError(err instanceof Error ? err.message : String(err));
															});
														}}
														className="lh-button inline-flex min-h-12 items-center justify-center gap-2 px-4 text-sm"
													>
														<Volume2Icon className="size-4" />
														<span>{copy.replayTurn}</span>
													</button>

													{!currentCheckpointProgress?.completed && (
														<button
															type="button"
															disabled={isTranscribing || isEvaluating}
															onClick={handleScaffoldOrReveal}
															data-testid="walk-scaffold-button"
															className="lh-button inline-flex min-h-12 items-center justify-center px-4 text-sm"
														>
															{(currentCheckpointProgress?.attempt ?? 1) <= 1 ? copy.askScaffold : copy.revealAndAdvance}
														</button>
													)}
												</div>

												{(isTranscribing || isEvaluating) && (
													<p role="status" className="inline-flex items-center gap-2 text-sm text-muted-foreground">
														<LoaderCircleIcon className="size-4 animate-spin" />
														<span>{isTranscribing ? copy.transcribing : copy.evaluating}</span>
													</p>
												)}

												{micBlocked && (
													<p role="status" className="text-xs leading-relaxed text-muted-foreground" data-testid="walk-mic-fallback">
														{copy.micFallbackNotice} ({micBlocked})
													</p>
												)}

												{sttError && (
													<p role="alert" data-testid="walk-stt-error" className="text-xs leading-relaxed text-destructive">
														{copy.sttFailedNotice} ({sttError})
													</p>
												)}

												<div className="space-y-2 pt-1">
													<textarea
														ref={inputRef}
														rows={2}
														value={typedDraft}
														onChange={(e) => setTypedDraft(e.target.value)}
														onKeyDown={(e) => {
															if (e.key === "Enter" && !e.shiftKey) {
																e.preventDefault();
																handleTypedSubmit();
															}
														}}
														placeholder={copy.typePlaceholder}
														aria-label={copy.typePlaceholder}
														data-testid="walk-typed-input"
														className="lh-field lh-input w-full resize-y rounded-md border border-input bg-background px-3.5 py-2.5 text-base text-foreground"
													/>
													<div className="flex justify-end">
														<button
															type="button"
															disabled={!typedDraft.trim() || isEvaluating || isTranscribing}
															onClick={handleTypedSubmit}
															data-testid="walk-submit-typed"
															className="lh-button inline-flex min-h-12 items-center gap-2 px-5 text-sm font-medium"
														>
															<SendIcon className="size-4" />
															<span>{copy.submitTyped}</span>
														</button>
													</div>
												</div>
											</div>
										</div>
									)}

									{prefetchSpeech.fallback && (
										<p role="status" className="text-xs text-muted-foreground">
											{copy.browserSpeechNotice}
										</p>
									)}
									{speechError && (
										<p role="alert" data-testid="walk-speech-error" className="text-xs text-destructive">
											{speechError}
										</p>
									)}
								</section>
							</div>
						</div>

						{/* Orienteering Route Control Table (Adjacent Flat Pane on desktop, seamless flow on mobile) */}
						<aside
							className="border-t border-border bg-background px-4 py-5 pb-8 lg:col-start-2 lg:row-span-2 lg:min-h-0 lg:overflow-y-auto lg:border-t-0 lg:border-l lg:px-5 lg:py-6"
							aria-label={copy.routeTableCaption}
							data-testid="walk-route-pane"
						>
							<h3 className="mb-3 text-base font-semibold text-foreground">{copy.routeTableCaption}</h3>
							<table className="lh-control-table">
								<thead>
									<tr>
										<th scope="col">{copy.colControl}</th>
										<th scope="col">{copy.colSegment}</th>
										<th scope="col">{copy.colState}</th>
									</tr>
								</thead>
								<tbody>
									{segments.map((seg, idx) => {
										const status = segmentStatus(seg, idx);
										const rowAttr = status === "current"
											? "current"
											: status === "upcoming"
												? "upcoming"
												: "visited";
										const hostLabel = WALK_HOSTS.find((h) => h.id === seg.speaker)?.shortName[walkLocale] ?? seg.speaker;
										const preview = seg.kind === "checkpoint"
											? `${copy.checkpointHeading(seg.controlNumber)}: ${seg.question}`
											: `${hostLabel}: ${seg.text}`;
										const stateText = status === "current"
											? copy.stateCurrent
											: status === "mastered"
												? copy.stateMastered
												: status === "revealed"
													? copy.stateRevealed
													: status === "visited"
														? copy.stateVisited
														: copy.stateUpcoming;
										return (
											<tr key={seg.id} data-status={rowAttr}>
												<td className="lh-control-number tabular-nums">
													{seg.kind === "checkpoint" ? `C${seg.controlNumber}` : idx + 1}
												</td>
												<th scope="row">
													<button
														type="button"
														onClick={() => jumpToSegment(idx)}
														className="min-h-12 py-1 text-left"
													>
														<span className="line-clamp-2 text-sm">
															<WalkMathText text={preview} />
														</span>
													</button>
												</th>
												<td className="lh-control-status">
													<span>
														<ControlGlyph kind={seg.kind} status={status} />
														<span>{stateText}</span>
													</span>
												</td>
											</tr>
										);
									})}
								</tbody>
							</table>
						</aside>
					</div>

					{/* Thumb-Friendly Bottom Transport Bar — pinned below mobile scroll container (zero overlap) and left column on desktop */}
					<div
						className="shrink-0 border-t border-border bg-background px-3 py-2.5 sm:px-8 sm:py-3 lg:col-start-1 lg:row-start-2"
						data-testid="walk-transport-bar"
					>
						<div className="mx-auto flex max-w-[68ch] flex-wrap items-center justify-between gap-2">
							<div className="flex items-center gap-1.5 sm:gap-2">
								<button
									type="button"
									disabled={currentIndex <= 0}
									onClick={() => jumpToSegment(currentIndex - 1)}
									aria-label={copy.prevStop}
									data-testid="walk-prev-button"
									className="lh-button inline-flex min-h-11 min-w-11 items-center justify-center px-2.5 sm:min-h-12 sm:min-w-12 sm:px-3"
								>
									<ChevronLeftIcon className="size-5" />
								</button>

								<button
									type="button"
									onClick={toggleWalkPlayback}
									aria-pressed={autoWalk}
									data-testid="walk-play-toggle"
									className="lh-button lh-button-primary inline-flex min-h-11 items-center justify-center gap-1.5 px-4 text-sm font-semibold sm:min-h-12 sm:gap-2 sm:px-6 sm:text-base"
								>
									{autoWalk || prefetchSpeech.isSpeaking ? (
										<>
											{prefetchSpeech.playback === "loading" ? (
												<LoaderCircleIcon className="size-5 animate-spin" />
											) : (
												<PauseIcon className="size-5" />
											)}
											<span>{copy.pauseWalk}</span>
										</>
									) : (
										<>
											<PlayIcon className="size-5" />
											<span>{visitedIds.size > 0 ? copy.resumeWalk : copy.playWalk}</span>
										</>
									)}
								</button>

								<button
									type="button"
									disabled={currentIndex >= segments.length - 1}
									onClick={() => jumpToSegment(currentIndex + 1)}
									aria-label={copy.nextStop}
									data-testid="walk-next-button"
									className="lh-button inline-flex min-h-11 min-w-11 items-center justify-center px-2.5 sm:min-h-12 sm:min-w-12 sm:px-3"
								>
									<ChevronRightIcon className="size-5" />
								</button>
							</div>

							<button
								type="button"
								aria-pressed={autoMic && !micBlocked}
								disabled={Boolean(micBlocked)}
								onClick={() => setAutoMic((v) => !v)}
								data-testid="walk-automic-toggle"
								className="lh-button inline-flex min-h-11 items-center gap-1.5 px-3 text-xs sm:min-h-12 sm:gap-2 sm:px-4 sm:text-sm"
							>
								{autoMic && !micBlocked ? <MicIcon className="size-4" /> : <MicOffIcon className="size-4" />}
								<span>{autoMic && !micBlocked ? copy.autoMicOn : copy.autoMicOff}</span>
							</button>
						</div>
					</div>
				</div>
			)}
		</main>
	);
}
