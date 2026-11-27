"use client";

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
	CheckCircle2Icon,
	CompassIcon,
	HelpCircleIcon,
	KeyboardIcon,
	LoaderCircleIcon,
	MicIcon,
	RotateCcwIcon,
	SendIcon,
	SquareIcon,
	TriangleAlertIcon,
	Volume2Icon,
	VolumeXIcon,
	XIcon,
} from "lucide-react";
import {
	applyFeynmanTurn,
	createFeynmanSession,
	evaluateExplanationDeterministic,
	type FeynmanChain,
	type FeynmanLocale,
	type FeynmanNode,
	type FeynmanNodeStatus,
	type FeynmanSession,
	type GraphChain,
	type GraphNode,
} from "@/src/core";
import { useI18n } from "@/lib/i18n";

export interface FeynmanStudioProps {
	initialTargetId?: string;
	nodes?: readonly GraphNode[];
	chains?: readonly GraphChain[];
	onClose?: () => void;
	onMastered?: (session: FeynmanSession) => void;
}

interface CopyBundle {
	title: string;
	targetLabel: string;
	topicPlaceholder: string;
	startTopic: string;
	resetSession: string;
	ttsOn: string;
	ttsOff: string;
	close: string;
	activeDoubtLabel: string;
	misconceptionResolved: string;
	misconceptionOpen: string;
	apprenticeTag: string;
	learnerTag: string;
	spokenTag: string;
	reductioTag: string;
	newlyLitPrefix: string;
	playLine: string;
	masteredHeading: string;
	masteredBody: string;
	explanationLabel: string;
	explanationPlaceholder: string;
	teachAction: string;
	teachingBusy: string;
	micRecord: string;
	micStop: string;
	micTranscribing: string;
	micFallbackNotice: string;
	shortcutHint: string;
	mapHeading: string;
	mapAriaLabel: string;
	progressCount: (lit: number, total: number) => string;
	statusLabels: Record<FeynmanNodeStatus, string>;
	roleLabels: Record<FeynmanNode["role"], string>;
	tableCode: string;
	tableProposition: string;
	tableStatus: string;
	hiddenPremiseHint: string;
	fissurePromptHeading: string;
	emptyGraphHeading: string;
	emptyGraphBody: string;
}

const COPY: Record<FeynmanLocale, CopyBundle> = {
	"zh-CN": {
		title: "自己讲一遍 · 查漏补缺",
		targetLabel: "要讲清楚的结论",
		topicPlaceholder: "输入你想试着讲明白的概念或问题…",
		startTopic: "换这个讲",
		resetSession: "重头再讲",
		ttsOn: "语音已开",
		ttsOff: "已静音",
		close: "关闭",
		activeDoubtLabel: "对方没听懂的地方",
		misconceptionResolved: "已讲清",
		misconceptionOpen: "还没解开",
		apprenticeTag: "听讲伙伴",
		learnerTag: "你的讲解",
		spokenTag: "语音",
		reductioTag: "追问一步",
		newlyLitPrefix: "已讲到：",
		playLine: "播放语音",
		masteredHeading: "前因后果全都讲通了",
		masteredBody: "所有关键前提和中间环节都已经串起来了，刚才容易混淆的地方也已彻底理清。",
		explanationLabel: "用自己的话把道理讲给对方听",
		explanationPlaceholder: "试着把为什么会这样、需要哪些前提条件一步步讲出来（漏掉关键条件时对方会追问你）…",
		teachAction: "发送讲解",
		teachingBusy: "对方正在想…",
		micRecord: "开口讲",
		micStop: "说完了",
		micTranscribing: "正在转成文字…",
		micFallbackNotice: "当前没法使用麦克风，可以直接打字讲解。",
		shortcutHint: "Ctrl + Enter 发送",
		mapHeading: "推导脉络（讲到的部分会亮起）",
		mapAriaLabel: "推导脉络图",
		progressCount: (lit, total) => `${lit} / ${total} 已讲到`,
		statusLabels: {
			unlit: "还没讲到",
			illuminated: "已讲清",
			fissure: "漏了一步",
		},
		roleLabels: {
			premise: "前提条件",
			intermediate: "中间环节",
			target: "最终结论",
		},
		tableCode: "编号",
		tableProposition: "要点",
		tableStatus: "状态",
		hiddenPremiseHint: "尚未讲到的前提（等你讲出这一步后显示具体内容）",
		fissurePromptHeading: "对方的追问",
		emptyGraphHeading: "选一个知识点，试着用自己的话讲清楚",
		emptyGraphBody: "在上方输入任意主题，或从知识图谱里选一个结论，能不看书讲明白才算真正学会。",
	},
	en: {
		title: "Explain It Yourself",
		targetLabel: "Concept to Explain",
		topicPlaceholder: "Enter a concept or conclusion to explain in your own words…",
		startTopic: "Switch Topic",
		resetSession: "Start Over",
		ttsOn: "Voice On",
		ttsOff: "Muted",
		close: "Close",
		activeDoubtLabel: "Where They're Stuck",
		misconceptionResolved: "Cleared Up",
		misconceptionOpen: "Still Unclear",
		apprenticeTag: "Study Partner",
		learnerTag: "Your Explanation",
		spokenTag: "Spoken",
		reductioTag: "Follow-up Question",
		newlyLitPrefix: "Covered: ",
		playLine: "Play audio",
		masteredHeading: "Every Step Explained Clearly",
		masteredBody: "You connected every underlying condition to the conclusion without missing a link.",
		explanationLabel: "Explain why it works in your own words",
		explanationPlaceholder: "Walk through the conditions, cause-and-effect, and limits in plain language…",
		teachAction: "Send Explanation",
		teachingBusy: "Thinking…",
		micRecord: "Speak",
		micStop: "Done",
		micTranscribing: "Transcribing…",
		micFallbackNotice: "Microphone unavailable here; switched to typing.",
		shortcutHint: "Ctrl + Enter to send",
		mapHeading: "Reasoning Steps Covered",
		mapAriaLabel: "Reasoning steps map",
		progressCount: (lit, total) => `${lit} / ${total} covered`,
		statusLabels: {
			unlit: "Not yet",
			illuminated: "Covered",
			fissure: "Gap",
		},
		roleLabels: {
			premise: "Condition",
			intermediate: "Step",
			target: "Conclusion",
		},
		tableCode: "#",
		tableProposition: "Key Point",
		tableStatus: "Status",
		hiddenPremiseHint: "Hidden prerequisite — explain its mechanism to illuminate the full statement.",
		fissurePromptHeading: "Socratic Reductio Challenge",
		emptyGraphHeading: "Choose a proposition to begin teaching",
		emptyGraphBody: "Enter a topic above or pick a graph conclusion to teach an AI apprentice carrying realistic misconceptions.",
	},
};

interface MapPoint {
	id: string;
	x: number;
	y: number;
	number: number;
}

interface JunctionPoint {
	id: string;
	x: number;
	y: number;
	chain: FeynmanChain;
}

function computeIlluminationLayout(nodes: readonly FeynmanNode[], chains: readonly FeynmanChain[]) {
	const layers = new Map<number, FeynmanNode[]>();
	let maxDepth = 0;
	for (const node of nodes) {
		maxDepth = Math.max(maxDepth, node.depth);
		const list = layers.get(node.depth) ?? [];
		list.push(node);
		layers.set(node.depth, list);
	}
	const levelCount = maxDepth + 1;
	const maxRowWidth = Math.max(1, ...[...layers.values()].map((l) => l.length));
	const width = Math.max(360, maxRowWidth * 108 + 72);
	const height = Math.max(248, levelCount * 86 + 64);

	const nodePoints = new Map<string, MapPoint>();
	nodes.forEach((node, idx) => {
		const row = layers.get(node.depth) ?? [node];
		const posInRow = row.findIndex((item) => item.id === node.id);
		const x =
			row.length === 1
				? width / 2
				: 56 + (posInRow * (width - 112)) / (row.length - 1);
		const progress = levelCount > 1 ? node.depth / (levelCount - 1) : 0.5;
		// Orienteering convention: foundational controls at bottom, target finish double-ring at top.
		const y = height - 44 - progress * (height - 92);
		nodePoints.set(node.id, {
			id: node.id,
			x,
			y,
			number: idx + 1,
		});
	});

	const junctions: JunctionPoint[] = [];
	for (const chain of chains) {
		if (chain.premises.length < 2) continue;
		const pCoords = chain.premises.map((p) => nodePoints.get(p)).filter((v): v is MapPoint => Boolean(v));
		const cCoord = nodePoints.get(chain.conclusion);
		if (pCoords.length === 0 || !cCoord) continue;
		const avgPx = pCoords.reduce((acc, p) => acc + p.x, 0) / pCoords.length;
		const minPy = Math.min(...pCoords.map((p) => p.y));
		junctions.push({
			id: chain.id,
			x: (avgPx * 0.65 + cCoord.x * 0.35),
			y: (minPy + cCoord.y) / 2,
			chain,
		});
	}

	return { width, height, nodePoints, junctions };
}

function segmentPath(x1: number, y1: number, x2: number, y2: number, startInset = 18, endInset = 18): string {
	const dx = x2 - x1;
	const dy = y2 - y1;
	const dist = Math.hypot(dx, dy);
	if (dist <= startInset + endInset + 4) {
		return `M${x1},${y1}L${x2},${y2}`;
	}
	const sx = x1 + (dx / dist) * startInset;
	const sy = y1 + (dy / dist) * startInset;
	const ex = x2 - (dx / dist) * endInset;
	const ey = y2 - (dy / dist) * endInset;
	return `M${sx.toFixed(1)},${sy.toFixed(1)}L${ex.toFixed(1)},${ey.toFixed(1)}`;
}

async function speakText(text: string, lang: string, voice?: string): Promise<void> {
	if (!text.trim() || typeof window === "undefined") return;
	try {
		const res = await fetch("/api/speech/tts", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ text, lang, ...(voice ? { voice } : {}) }),
		});
		if (res.ok && typeof Audio !== "undefined") {
			const blob = await res.blob();
			const url = URL.createObjectURL(blob);
			try {
				const audio = new Audio(url);
				await audio.play();
			} finally {
				URL.revokeObjectURL(url);
			}
			return;
		}
	} catch {
		// Fall back to browser speechSynthesis when local speech service is offline.
	}
	if (typeof window !== "undefined" && "speechSynthesis" in window && typeof SpeechSynthesisUtterance !== "undefined") {
		const utterance = new SpeechSynthesisUtterance(text);
		utterance.lang = lang;
		window.speechSynthesis.cancel();
		window.speechSynthesis.speak(utterance);
	}
}

export function FeynmanStudio({
	initialTargetId,
	nodes = [],
	chains = [],
	onClose,
	onMastered,
}: FeynmanStudioProps) {
	const { locale: rawLocale } = useI18n();
	const uiLocale: FeynmanLocale = rawLocale === "zh-CN" ? "zh-CN" : "en";
	const copy = COPY[uiLocale];
	const svgUid = useId().replace(/[^a-zA-Z0-9-]/g, "");
	const explanationId = useId();
	const targetPickerId = useId();
	const textareaRef = useRef<HTMLTextAreaElement | null>(null);
	const notifiedMasterySessionRef = useRef<string | null>(null);

	const propositionNodes = useMemo(
		() => nodes.filter((n) => !n.id.startsWith("arg_")),
		[nodes],
	);

	const defaultTargetId = useMemo(() => {
		if (initialTargetId && propositionNodes.some((n) => n.id === initialTargetId)) {
			return initialTargetId;
		}
		const joint = chains.find((c) => c.premises.length >= 2 && propositionNodes.some((n) => n.id === c.conclusion));
		if (joint) return joint.conclusion;
		const single = chains.find((c) => propositionNodes.some((n) => n.id === c.conclusion));
		if (single) return single.conclusion;
		return propositionNodes[0]?.id ?? initialTargetId ?? "";
	}, [initialTargetId, propositionNodes, chains]);

	const [selectedTargetId, setSelectedTargetId] = useState<string>(defaultTargetId);
	const [customTopic, setCustomTopic] = useState<string>("");

	const buildLocalInitialSession = useCallback(
		(targetId: string): FeynmanSession | null => {
			if (!targetId || propositionNodes.length === 0) return null;
			if (!propositionNodes.some((n) => n.id === targetId)) return null;
			return createFeynmanSession({
				id: `feyn_local_${targetId}`,
				targetNodeId: targetId,
				nodes: propositionNodes,
				chains,
				locale: uiLocale,
			});
		},
		[propositionNodes, chains, uiLocale],
	);

	const [session, setSession] = useState<FeynmanSession | null>(() =>
		buildLocalInitialSession(defaultTargetId),
	);
	const [selectedMapNodeId, setSelectedMapNodeId] = useState<string | null>(defaultTargetId || null);
	const [draft, setDraft] = useState<string>("");
	const [draftVia, setDraftVia] = useState<"speech" | "typed">("typed");
	const [busy, setBusy] = useState<boolean>(false);
	const [error, setError] = useState<string | null>(null);
	const [ttsEnabled, setTtsEnabled] = useState<boolean>(false);

	// Microphone recording state with graceful fallback to typing
	const [recordingState, setRecordingState] = useState<"idle" | "recording" | "transcribing">("idle");
	const [micFallback, setMicFallback] = useState<boolean>(false);
	const mediaRecorderRef = useRef<MediaRecorder | null>(null);
	const mediaStreamRef = useRef<MediaStream | null>(null);

	const startRemoteOrLocalSession = useCallback(
		async (opts: { targetNodeId?: string; topic?: string }) => {
			setError(null);
			setBusy(true);
			try {
				const res = await fetch("/api/feynman", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						action: "start",
						...(opts.targetNodeId ? { targetNodeId: opts.targetNodeId } : {}),
						...(opts.topic ? { topic: opts.topic } : {}),
						locale: uiLocale,
						...(propositionNodes.length > 0 ? { nodes: propositionNodes, chains } : {}),
					}),
				});
				if (!res.ok) {
					const payload = (await res.json().catch(() => ({}))) as { error?: string };
					throw new Error(payload.error || `HTTP ${res.status}`);
				}
				const data = (await res.json()) as { session: FeynmanSession };
				setSession(data.session);
				setSelectedTargetId(data.session.targetNodeId);
				setSelectedMapNodeId(data.session.targetNodeId);
				if (ttsEnabled && data.session.turns[0]) {
					void speakText(data.session.turns[0].text, data.session.locale, data.session.persona.voiceHint);
				}
			} catch (err) {
				// In offline/unit-test environments without an active HTTP host, fall back to deterministic core session.
				const isRelativeUrlEnvError = err instanceof TypeError;
				if (isRelativeUrlEnvError && opts.targetNodeId) {
					const local = buildLocalInitialSession(opts.targetNodeId);
					if (local) {
						setSession(local);
						setSelectedMapNodeId(local.targetNodeId);
						return;
					}
				}
				setError(err instanceof Error ? err.message : String(err));
			} finally {
				setBusy(false);
			}
		},
		[uiLocale, propositionNodes, chains, ttsEnabled, buildLocalInitialSession],
	);

	// Sync locale changes onto locally seeded session when no turns have occurred yet.
	useEffect(() => {
		if (session && session.turnCount === 0 && session.locale !== uiLocale && propositionNodes.length > 0) {
			const refreshed = buildLocalInitialSession(session.targetNodeId);
			if (refreshed) setSession(refreshed);
		}
	}, [uiLocale, session, propositionNodes.length, buildLocalInitialSession]);

	// Auto-start from server if no inline nodes were passed but initialTargetId is set.
	useEffect(() => {
		if (!session && initialTargetId && propositionNodes.length === 0) {
			void startRemoteOrLocalSession({ targetNodeId: initialTargetId });
		}
	}, [session, initialTargetId, propositionNodes.length, startRemoteOrLocalSession]);

	// Fire onMastered once per mastered session id.
	useEffect(() => {
		if (session?.mastered && notifiedMasterySessionRef.current !== session.id) {
			notifiedMasterySessionRef.current = session.id;
			onMastered?.(session);
		}
	}, [session, onMastered]);

	// Clean up active microphone stream on unmount.
	useEffect(() => {
		return () => {
			if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
				mediaRecorderRef.current.stop();
			}
			mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
		};
	}, []);

	const submitExplanation = useCallback(
		async (overrideText?: string, viaOverride?: "speech" | "typed") => {
			if (!session || busy) return;
			const text = (overrideText ?? draft).trim();
			if (!text) return;
			const via = viaOverride ?? draftVia;
			setBusy(true);
			setError(null);

			try {
				let updatedSession: FeynmanSession | null = null;
				try {
					const res = await fetch("/api/feynman", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							action: "teach",
							sessionId: session.id,
							session,
							explanation: text,
							via,
						}),
					});
					if (!res.ok) {
						const payload = (await res.json().catch(() => ({}))) as { error?: string };
						throw new Error(payload.error || `HTTP ${res.status}`);
					}
					const data = (await res.json()) as { session: FeynmanSession };
					updatedSession = data.session;
				} catch (err) {
					if (err instanceof TypeError) {
						// Offline/DOM test environment fallback using pure core deterministic evaluator.
						const evaluation = evaluateExplanationDeterministic(session, text);
						updatedSession = applyFeynmanTurn(session, evaluation, { text, via });
					} else {
						throw err;
					}
				}

				setSession(updatedSession);
				setDraft("");
				setDraftVia("typed");

				// Focus any newly detected fissure on the map so the learner sees the broken link immediately.
				const activeFissure = updatedSession.subgraph.nodes.find((n) => n.status === "fissure");
				if (activeFissure) {
					setSelectedMapNodeId(activeFissure.id);
				}

				if (ttsEnabled) {
					const lastTurn = updatedSession.turns[updatedSession.turns.length - 1];
					if (lastTurn && lastTurn.speaker === "apprentice") {
						void speakText(lastTurn.text, updatedSession.locale, updatedSession.persona.voiceHint);
					}
				}
			} catch (err) {
				setError(err instanceof Error ? err.message : String(err));
			} finally {
				setBusy(false);
			}
		},
		[session, busy, draft, draftVia, ttsEnabled],
	);

	const fallbackToTyping = useCallback(() => {
		setMicFallback(true);
		setRecordingState("idle");
		textareaRef.current?.focus();
	}, []);

	const toggleMicrophone = useCallback(async () => {
		if (recordingState === "recording") {
			mediaRecorderRef.current?.stop();
			return;
		}
		if (
			typeof navigator === "undefined" ||
			!navigator.mediaDevices?.getUserMedia ||
			typeof MediaRecorder === "undefined"
		) {
			fallbackToTyping();
			return;
		}
		setError(null);
		try {
			const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			mediaStreamRef.current = stream;
			const recorder = new MediaRecorder(stream);
			mediaRecorderRef.current = recorder;
			const chunks: Blob[] = [];
			recorder.ondataavailable = (ev) => {
				if (ev.data.size > 0) chunks.push(ev.data);
			};
			recorder.onstop = async () => {
				stream.getTracks().forEach((t) => t.stop());
				mediaStreamRef.current = null;
				mediaRecorderRef.current = null;
				const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
				if (blob.size === 0) {
					setRecordingState("idle");
					return;
				}
				setRecordingState("transcribing");
				try {
					const form = new FormData();
					form.set("audio", blob, "feynman.webm");
					form.set("lang", session?.locale ?? uiLocale);
					const res = await fetch("/api/speech/stt", { method: "POST", body: form });
					if (!res.ok) {
						fallbackToTyping();
						return;
					}
					const recognised = (await res.json()) as { text?: string };
					if (recognised.text?.trim()) {
						setDraft((prev) => (prev ? `${prev} ${recognised.text!.trim()}` : recognised.text!.trim()));
						setDraftVia("speech");
						setRecordingState("idle");
						textareaRef.current?.focus();
					} else {
						setRecordingState("idle");
					}
				} catch {
					fallbackToTyping();
				}
			};
			recorder.start();
			setRecordingState("recording");
		} catch {
			fallbackToTyping();
		}
	}, [recordingState, fallbackToTyping, session?.locale, uiLocale]);

	const mapLayout = useMemo(
		() =>
			session
				? computeIlluminationLayout(session.subgraph.nodes, session.subgraph.chains)
				: null,
		[session],
	);

	const illuminatedCount = useMemo(
		() => session?.subgraph.nodes.filter((n) => n.status === "illuminated").length ?? 0,
		[session],
	);
	const totalRequired = session?.subgraph.nodes.length ?? 0;

	const inspectedNode = useMemo(() => {
		if (!session) return null;
		return (
			session.subgraph.nodes.find((n) => n.id === selectedMapNodeId) ??
			session.subgraph.nodes.find((n) => n.status === "fissure") ??
			session.subgraph.nodes.find((n) => n.id === session.targetNodeId) ??
			session.subgraph.nodes[0] ??
			null
		);
	}, [session, selectedMapNodeId]);

	const nodeById = useMemo(
		() => new Map((session?.subgraph.nodes ?? []).map((n) => [n.id, n])),
		[session],
	);

	return (
		<section
			data-testid="feynman-studio"
			aria-label={copy.title}
			className="flex min-h-[34rem] w-full flex-col border border-border bg-background text-foreground rounded-lg overflow-hidden"
		>
			{/* Shared Top Bar */}
			<header className="flex min-h-[3.75rem] flex-wrap items-center justify-between gap-3 border-b border-border bg-background px-5 py-2.5">
				<div className="flex min-w-0 items-center gap-3">
					<CompassIcon aria-hidden className="size-5 shrink-0 text-primary" />
					<h2 className="font-title truncate text-lg font-semibold text-foreground">
						{copy.title}
					</h2>
					{session && (
						<span
							data-testid="feynman-progress-chip"
							className="lh-phase-chip tabular-nums"
						>
							{copy.progressCount(illuminatedCount, totalRequired)}
						</span>
					)}
				</div>

				<div className="flex flex-wrap items-center gap-2">
					{propositionNodes.length > 1 && (
						<div className="flex items-center gap-2">
							<label htmlFor={targetPickerId} className="sr-only">
								{copy.targetLabel}
							</label>
							<select
								id={targetPickerId}
								data-testid="feynman-target-select"
								value={selectedTargetId}
								disabled={busy}
								onChange={(e) => {
									const nextId = e.target.value;
									setSelectedTargetId(nextId);
									void startRemoteOrLocalSession({ targetNodeId: nextId });
								}}
								className="lh-field min-h-11 py-1.5 text-sm"
							>
								{propositionNodes.map((n) => (
									<option key={n.id} value={n.id}>
										{n.name}
									</option>
								))}
							</select>
						</div>
					)}

					<button
						type="button"
						data-testid="feynman-tts-toggle"
						aria-pressed={ttsEnabled}
						onClick={() => setTtsEnabled((v) => !v)}
						className="lh-button min-h-11 px-3 text-sm"
					>
						{ttsEnabled ? (
							<Volume2Icon aria-hidden className="size-4 text-primary" />
						) : (
							<VolumeXIcon aria-hidden className="size-4 text-muted-foreground" />
						)}
						<span>{ttsEnabled ? copy.ttsOn : copy.ttsOff}</span>
					</button>

					{session && (
						<button
							type="button"
							data-testid="feynman-reset"
							disabled={busy}
							onClick={() =>
								void startRemoteOrLocalSession(
									propositionNodes.some((n) => n.id === session.targetNodeId)
										? { targetNodeId: session.targetNodeId }
										: { topic: session.topicTitle },
								)
							}
							className="lh-button min-h-11 px-3 text-sm"
						>
							<RotateCcwIcon aria-hidden className="size-4" />
							<span>{copy.resetSession}</span>
						</button>
					)}

					{onClose && (
						<button
							type="button"
							data-testid="feynman-close"
							aria-label={copy.close}
							onClick={onClose}
							className="lh-icon-button min-h-11 min-w-11"
						>
							<XIcon aria-hidden className="size-4" />
						</button>
					)}
				</div>
			</header>

			{!session ? (
				<div className="flex flex-1 flex-col items-start justify-center gap-4 p-6">
					<h3 className="text-base font-semibold text-foreground">{copy.emptyGraphHeading}</h3>
					<p className="max-w-[65ch] text-sm leading-relaxed text-muted-foreground">
						{copy.emptyGraphBody}
					</p>
					<form
						onSubmit={(e) => {
							e.preventDefault();
							if (customTopic.trim()) {
								void startRemoteOrLocalSession({ topic: customTopic.trim() });
							}
						}}
						className="flex w-full max-w-xl flex-wrap items-center gap-2"
					>
						<input
							type="text"
							data-testid="feynman-topic-input"
							value={customTopic}
							onChange={(e) => setCustomTopic(e.target.value)}
							placeholder={copy.topicPlaceholder}
							className="lh-field min-h-11 flex-1 text-sm"
						/>
						<button
							type="button"
							disabled={busy || !customTopic.trim()}
							onClick={() => {
								if (customTopic.trim()) {
									void startRemoteOrLocalSession({ topic: customTopic.trim() });
								}
							}}
							className="lh-button lh-button-primary min-h-11"
						>
							{copy.startTopic}
						</button>
					</form>
					{error && (
						<p role="alert" className="text-sm text-destructive">
							{error}
						</p>
					)}
				</div>
			) : (
				<div className="grid flex-1 min-h-0 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_25rem]">
					{/* Left Column: Apprentice Doubt Header + Live Dialogue + Voice/Text Teaching Composer */}
					<div className="flex min-w-0 min-h-0 flex-col bg-background">
						{/* Apprentice Persona & Active Doubt Header */}
						<div
							data-testid="feynman-persona-header"
							className="border-b border-border bg-card px-5 py-3.5"
						>
							<div className="flex flex-wrap items-center justify-between gap-2">
								<div className="flex items-center gap-2">
									<HelpCircleIcon aria-hidden className="size-4 text-primary" />
									<span className="font-semibold text-sm text-foreground">
										{session.persona.name}
									</span>
									<span className="rounded border border-border bg-background px-2 py-0.5 text-xs text-muted-foreground">
										{session.persona.roleLabel}
									</span>
								</div>
								<div className="flex flex-wrap items-center gap-1.5">
									{session.persona.misconceptions.map((m) => (
										<span
											key={m.id}
											data-testid={`misconception-pill-${m.id}`}
											className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-0.5 text-xs"
											style={{
												color: m.resolved ? "var(--lh-success)" : "var(--lh-warning)",
											}}
										>
											{m.resolved ? (
												<CheckCircle2Icon aria-hidden className="size-3.5" />
											) : (
												<TriangleAlertIcon aria-hidden className="size-3.5" />
											)}
											<span>{m.resolved ? copy.misconceptionResolved : copy.misconceptionOpen}</span>
										</span>
									))}
								</div>
							</div>
							<p className="mt-2 max-w-[68ch] text-sm leading-relaxed text-foreground">
								<strong className="font-semibold">{copy.activeDoubtLabel}：</strong>
								{session.persona.activeDoubt}
							</p>
						</div>

						{/* Mastery Banner when structural mastery achieved */}
						{session.mastered && (
							<div
								role="status"
								data-testid="feynman-mastered-banner"
								className="flex items-start gap-3 border-b border-border px-5 py-3.5"
								style={{ background: "color-mix(in srgb, var(--lh-thicket) 14%, var(--background))" }}
							>
								<CheckCircle2Icon
									aria-hidden
									className="mt-0.5 size-5 shrink-0"
									style={{ color: "var(--lh-success)" }}
								/>
								<div className="min-w-0">
									<h3 className="text-sm font-semibold" style={{ color: "var(--lh-success)" }}>
										{copy.masteredHeading}
									</h3>
									<p className="mt-0.5 max-w-[68ch] text-sm leading-relaxed text-foreground">
										{copy.masteredBody}
									</p>
								</div>
							</div>
						)}

						{/* Dialogue Stream */}
						<ol
							data-testid="feynman-dialogue-list"
							className="flex-1 divide-y divide-border overflow-y-auto px-5"
						>
							{session.turns.map((turn, idx) => {
								const isApprentice = turn.speaker === "apprentice";
								return (
									<li
										key={turn.id}
										data-testid={`feynman-turn-${turn.speaker}-${idx}`}
										className="py-4"
									>
										<div className="flex flex-wrap items-center justify-between gap-2">
											<div className="flex flex-wrap items-center gap-2">
												<span
													className="lh-label rounded px-2 py-0.5 text-xs"
													style={
														isApprentice
															? {
																	background: "var(--lh-course-surface)",
																	color: "var(--lh-course-ink)",
																}
															: {
																	background: "var(--secondary)",
																	color: "var(--secondary-foreground)",
																}
													}
												>
													{isApprentice
														? `${copy.apprenticeTag} · ${session.persona.name}`
														: copy.learnerTag}
												</span>
												{turn.via === "speech" && (
													<span className="rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground">
														{copy.spokenTag}
													</span>
												)}
												{turn.isReductio && (
													<span
														data-testid="feynman-reductio-badge"
														className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-xs font-semibold"
														style={{
															background: "color-mix(in srgb, var(--lh-open) 32%, var(--background))",
															color: "var(--lh-warning)",
														}}
													>
														<TriangleAlertIcon aria-hidden className="size-3.5" />
														{copy.reductioTag}
													</span>
												)}
											</div>

											{isApprentice && (
												<button
													type="button"
													aria-label={copy.playLine}
													onClick={() =>
														void speakText(turn.text, session.locale, session.persona.voiceHint)
													}
													className="lh-icon-button min-h-11 min-w-11"
												>
													<Volume2Icon aria-hidden className="size-4" />
												</button>
											)}
										</div>

										<p className="lh-prose mt-2 max-w-[68ch] whitespace-pre-wrap text-foreground">
											{turn.text}
										</p>

										{turn.newlyIlluminatedIds && turn.newlyIlluminatedIds.length > 0 && (
											<div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-xs">
												<span className="font-medium" style={{ color: "var(--lh-success)" }}>
													{copy.newlyLitPrefix}
												</span>
												{turn.newlyIlluminatedIds.map((id) => {
													const node = nodeById.get(id);
													const number = mapLayout?.nodePoints.get(id)?.number;
													return (
														<span
															key={id}
															className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 tabular-nums"
															style={{ color: "var(--lh-success)" }}
														>
															<CheckCircle2Icon aria-hidden className="size-3" />
															<span>
																{number ? `#${number} ` : ""}
																{node?.name ?? id}
															</span>
														</span>
													);
												})}
											</div>
										)}
									</li>
								);
							})}
						</ol>

						{/* Composer */}
						<form
							onSubmit={(e) => {
								e.preventDefault();
								void submitExplanation();
							}}
							className="border-t border-border bg-card px-5 py-3.5"
						>
							{micFallback && (
								<p
									role="status"
									data-testid="feynman-mic-fallback"
									className="mb-2 flex items-center gap-1.5 text-xs text-muted-foreground"
								>
									<KeyboardIcon aria-hidden className="size-3.5 shrink-0" />
									<span>{copy.micFallbackNotice}</span>
								</p>
							)}
							{error && (
								<p role="alert" className="mb-2 text-sm text-destructive">
									{error}
								</p>
							)}

							<label htmlFor={explanationId} className="block text-sm font-medium text-foreground">
								{copy.explanationLabel}
							</label>
							<textarea
								ref={textareaRef}
								id={explanationId}
								data-testid="feynman-input"
								rows={3}
								value={draft}
								disabled={busy || recordingState === "transcribing"}
								placeholder={copy.explanationPlaceholder}
								onChange={(e) => {
									setDraft(e.target.value);
									setDraftVia("typed");
								}}
								onKeyDown={(e) => {
									if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && draft.trim()) {
										e.preventDefault();
										void submitExplanation();
									}
								}}
								className="lh-field mt-1.5 w-full resize-y text-sm leading-relaxed"
							/>

							<div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
								<div className="flex flex-wrap items-center gap-2">
									<button
										type="button"
										data-testid="feynman-mic-button"
										disabled={busy || recordingState === "transcribing"}
										aria-pressed={recordingState === "recording"}
										onClick={() => void toggleMicrophone()}
										className="lh-button min-h-11 px-3 text-sm"
									>
										{recordingState === "transcribing" ? (
											<LoaderCircleIcon aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />
										) : recordingState === "recording" ? (
											<SquareIcon aria-hidden className="size-4 text-destructive" />
										) : (
											<MicIcon aria-hidden className="size-4" />
										)}
										<span>
											{recordingState === "transcribing"
												? copy.micTranscribing
												: recordingState === "recording"
													? copy.micStop
													: copy.micRecord}
										</span>
									</button>
									<span className="text-xs text-muted-foreground">{copy.shortcutHint}</span>
								</div>

								<button
									type="button"
									data-testid="feynman-submit"
									disabled={busy || !draft.trim()}
									onClick={() => void submitExplanation()}
									className="lh-button lh-button-primary min-h-11 px-4"
								>
									{busy ? (
										<LoaderCircleIcon aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />
									) : (
										<SendIcon aria-hidden className="size-4" />
									)}
									<span>{busy ? copy.teachingBusy : copy.teachAction}</span>
								</button>
							</div>
						</form>
					</div>

					{/* Right Column: Live Prerequisite Illumination Map & Control Description Table */}
					<aside
						data-testid="feynman-illumination-pane"
						className="flex min-w-0 min-h-0 flex-col gap-4 overflow-y-auto border-t border-border bg-background p-5 lg:border-t-0 lg:border-l"
					>
						<div className="flex items-center justify-between gap-2">
							<h3 className="text-base font-semibold text-foreground">{copy.mapHeading}</h3>
							<span className="text-xs font-medium tabular-nums text-muted-foreground">
								{session.topicTitle}
							</span>
						</div>

						{/* Authored Orienteering Prerequisite Hypergraph SVG */}
						{mapLayout && (
							<div className="lh-terrain-frame">
								<svg
									data-testid="feynman-svg-map"
									viewBox={`0 0 ${mapLayout.width} ${mapLayout.height}`}
									className="lh-route-terrain"
									role="group"
									aria-labelledby={`${svgUid}-map-title`}
								>
									<title id={`${svgUid}-map-title`}>{copy.mapAriaLabel}</title>
									<defs>
										<pattern
											id={`${svgUid}-terrain`}
											width="360"
											height="250"
											patternUnits="userSpaceOnUse"
										>
											<rect width="360" height="250" fill="var(--lh-terrain-ground)" />
											<path
												d="M0 0h165c-18 38 6 76-28 116C108 148 58 138 0 168Z"
												fill="var(--lh-terrain-open)"
												opacity="0.55"
											/>
											<path
												d="M210 168c58 6 78-28 150-18v100H115c28-48 48-82 95-82Z"
												fill="var(--lh-terrain-thicket)"
												opacity="0.45"
											/>
											<g
												fill="none"
												stroke="var(--lh-terrain-contour)"
												strokeWidth="1"
												opacity="0.55"
											>
												<path d="M18 58c42-18 82 10 118-10M26 208c42-18 78 2 122-14M188 122c42-14 82 6 142-10" />
											</g>
										</pattern>
									</defs>

									<rect
										width={mapLayout.width}
										height={mapLayout.height}
										fill={`url(#${svgUid}-terrain)`}
									/>

									{/* Single-premise direct chains */}
									{session.subgraph.chains
										.filter((c) => c.premises.length === 1)
										.map((chain) => {
											const from = mapLayout.nodePoints.get(chain.premises[0]!);
											const to = mapLayout.nodePoints.get(chain.conclusion);
											if (!from || !to) return null;
											const stroke = chain.illuminated
												? "var(--lh-course)"
												: chain.hasFissure
													? "var(--lh-warning)"
													: "var(--muted-foreground)";
											return (
												<path
													key={chain.id}
													data-testid={`feynman-edge-${chain.id}`}
													d={segmentPath(from.x, from.y, to.x, to.y)}
													fill="none"
													stroke={stroke}
													strokeWidth={chain.illuminated || chain.hasFissure ? 2.25 : 1.5}
													strokeDasharray={chain.illuminated ? undefined : "5 3"}
												/>
											);
										})}

									{/* Multi-premise `arg_` junctions & legs */}
									{mapLayout.junctions.map((junc) => {
										const conclusionPt = mapLayout.nodePoints.get(junc.chain.conclusion);
										const juncStroke = junc.chain.illuminated
											? "var(--lh-course)"
											: junc.chain.hasFissure
												? "var(--lh-warning)"
												: "var(--muted-foreground)";
										return (
											<g key={junc.id} data-testid={`feynman-junction-${junc.id}`}>
												{junc.chain.premises.map((pId) => {
													const pPt = mapLayout.nodePoints.get(pId);
													const pNode = nodeById.get(pId);
													if (!pPt) return null;
													const isLit = pNode?.status === "illuminated";
													const isFissure = pNode?.status === "fissure";
													return (
														<path
															key={`${junc.id}-${pId}`}
															d={segmentPath(pPt.x, pPt.y, junc.x, junc.y, 17, 9)}
															fill="none"
															stroke={
																isFissure
																	? "var(--lh-warning)"
																	: isLit
																		? "var(--lh-course)"
																		: "var(--muted-foreground)"
															}
															strokeWidth={isFissure || isLit ? 2.25 : 1.5}
															strokeDasharray={isLit ? undefined : "4 3"}
														/>
													);
												})}
												{conclusionPt && (
													<path
														d={segmentPath(junc.x, junc.y, conclusionPt.x, conclusionPt.y, 9, 19)}
														fill="none"
														stroke={juncStroke}
														strokeWidth={junc.chain.illuminated || junc.chain.hasFissure ? 2.25 : 1.5}
														strokeDasharray={junc.chain.illuminated ? undefined : "4 3"}
													/>
												)}
												<polygon
													points={`${junc.x},${junc.y - 8} ${junc.x + 8},${junc.y} ${junc.x},${junc.y + 8} ${junc.x - 8},${junc.y}`}
													fill={
														junc.chain.illuminated
															? "var(--lh-course-surface)"
															: junc.chain.hasFissure
																? "var(--lh-open)"
																: "var(--background)"
													}
													stroke={juncStroke}
													strokeWidth="1.75"
												/>
											</g>
										);
									})}

									{/* Proposition Control Nodes */}
									{session.subgraph.nodes.map((node) => {
										const pt = mapLayout.nodePoints.get(node.id);
										if (!pt) return null;
										const isSelected = inspectedNode?.id === node.id;
										const isTarget = node.role === "target";
										const strokeColor =
											node.status === "illuminated"
												? "var(--lh-success)"
												: node.status === "fissure"
													? "var(--lh-warning)"
													: "var(--lh-course)";
										const fillColor =
											node.status === "illuminated"
												? "var(--lh-course-surface)"
												: node.status === "fissure"
													? "var(--lh-open)"
													: "var(--background)";

										return (
											<g
												key={node.id}
												data-testid={`feynman-map-node-${node.id}`}
												data-status={node.status}
												role="button"
												tabIndex={0}
												aria-label={`#${pt.number} ${node.name} — ${copy.statusLabels[node.status]}`}
												onClick={() => setSelectedMapNodeId(node.id)}
												onKeyDown={(e) => {
													if (e.key === "Enter" || e.key === " ") {
														e.preventDefault();
														setSelectedMapNodeId(node.id);
													}
												}}
												className="lh-map-control lh-map-control-interactive"
											>
												{/* 44px-equivalent accessible SVG hit target */}
												<circle
													cx={pt.x}
													cy={pt.y}
													r={22}
													fill="transparent"
													stroke={isSelected ? "var(--ring)" : "transparent"}
													strokeWidth={isSelected ? 2 : 0}
													className="lh-map-hit"
												/>
												{isTarget && (
													<circle
														cx={pt.x}
														cy={pt.y}
														r={18}
														fill="none"
														stroke={strokeColor}
														strokeWidth="1.75"
														strokeDasharray={node.status === "unlit" ? "4 3" : undefined}
													/>
												)}
												<circle
													cx={pt.x}
													cy={pt.y}
													r={14}
													fill={fillColor}
													stroke={strokeColor}
													strokeWidth="2"
													strokeDasharray={node.status === "unlit" ? "4 3" : undefined}
												/>
												<text
													x={pt.x}
													y={pt.y + 5}
													textAnchor="middle"
													fill="var(--foreground)"
													className="lh-map-number tabular-nums"
												>
													{pt.number}
												</text>
											</g>
										);
									})}
								</svg>
							</div>
						)}

						{/* Selected Fissure / Node Detail Inspector */}
						{inspectedNode && (
							<div
								data-testid="feynman-node-detail"
								className="border-t border-border pt-3.5"
							>
								<div className="flex items-center justify-between gap-2">
									<span className="text-sm font-semibold text-foreground">
										#{mapLayout?.nodePoints.get(inspectedNode.id)?.number ?? 1} · {inspectedNode.name}
									</span>
									<span
										className="rounded border border-border bg-card px-2 py-0.5 text-xs font-medium"
										style={{
											color:
												inspectedNode.status === "illuminated"
													? "var(--lh-success)"
													: inspectedNode.status === "fissure"
														? "var(--lh-warning)"
														: "var(--muted-foreground)",
										}}
									>
										{copy.statusLabels[inspectedNode.status]}
									</span>
								</div>
								<p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
									{inspectedNode.status === "illuminated" || inspectedNode.role === "target"
										? inspectedNode.statement
										: copy.hiddenPremiseHint}
								</p>
								{inspectedNode.status === "fissure" && inspectedNode.fissureQuestion && (
									<div
										data-testid="feynman-fissure-callout"
										className="mt-2.5 border-y border-border px-3 py-2.5 text-xs leading-relaxed"
										style={{
											background: "color-mix(in srgb, var(--lh-open) 24%, var(--background))",
											color: "var(--foreground)",
										}}
									>
										<strong className="font-semibold" style={{ color: "var(--lh-warning)" }}>
											{copy.fissurePromptHeading}：
										</strong>
										{inspectedNode.fissureQuestion}
									</div>
								)}
							</div>
						)}

						{/* Flat Orienteering Control Description Table */}
						<div className="lh-control-descriptions">
							<table className="lh-control-table" data-testid="feynman-control-table">
								<thead>
									<tr>
										<th scope="col">{copy.tableCode}</th>
										<th scope="col">{copy.tableProposition}</th>
										<th scope="col">{copy.tableStatus}</th>
									</tr>
								</thead>
								<tbody>
									{session.subgraph.nodes.map((node) => {
										const number = mapLayout?.nodePoints.get(node.id)?.number ?? 1;
										const tableStatus =
											node.status === "illuminated"
												? "visited"
												: node.status === "fissure"
													? "current"
													: "upcoming";
										return (
											<tr
												key={node.id}
												data-status={tableStatus}
												data-feynman-status={node.status}
											>
												<td className="lh-control-number tabular-nums">{number}</td>
												<th scope="row">
													<button
														type="button"
														onClick={() => setSelectedMapNodeId(node.id)}
														className="min-h-11 py-1 text-left"
													>
														<span className="font-medium text-foreground">{node.name}</span>
														<span className="ml-1.5 text-xs text-muted-foreground">
															({copy.roleLabels[node.role]})
														</span>
													</button>
												</th>
												<td className="lh-control-status">
													<span>
														{node.status === "illuminated" ? (
															<CheckCircle2Icon aria-hidden className="size-3.5" />
														) : node.status === "fissure" ? (
															<TriangleAlertIcon
																aria-hidden
																className="size-3.5"
																style={{ color: "var(--lh-warning)" }}
															/>
														) : null}
														{copy.statusLabels[node.status]}
													</span>
												</td>
											</tr>
										);
									})}
								</tbody>
							</table>
						</div>
					</aside>
				</div>
			)}
		</section>
	);
}
