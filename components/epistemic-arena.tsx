"use client";

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
	BookOpenIcon,
	CheckCircle2Icon,
	FileWarningIcon,
	GavelIcon,
	KeyboardIcon,
	LoaderCircleIcon,
	MicIcon,
	PlayIcon,
	PlusIcon,
	ScaleIcon,
	SendIcon,
	ShieldCheckIcon,
	SquareIcon,
	Trash2Icon,
	TriangleAlertIcon,
	Volume2Icon,
	VolumeXIcon,
	XIcon,
} from "lucide-react";
import {
	applyArenaInterrogation,
	applyArenaVerdict,
	createArenaSession,
	interrogateArenaDeterministic,
	validateScopedVerdict,
	type ArenaEvidenceSlice,
	type ArenaLocale,
	type ArenaRole,
	type ArenaSession,
	type ArenaTarget,
	type EpistemicVerdictKind,
	type GraphChain,
	type GraphNode,
	type ScopedEpistemicVerdict,
} from "@/src/core";
import { useI18n } from "@/lib/i18n";

export interface EpistemicArenaProps {
	initialNodeId?: string;
	initialClaim?: string;
	initialSourceId?: string;
	nodes?: readonly GraphNode[];
	chains?: readonly GraphChain[];
	evidence?: readonly ArenaEvidenceSlice[];
	onVerdictCommitted?: (result: {
		session: ArenaSession;
		verdict: ScopedEpistemicVerdict;
		committedNodeId?: string;
	}) => void;
	onClose?: () => void;
}

interface ArenaCopy {
	title: string;
	roundBadge: (round: number) => string;
	unverifiedBadge: string;
	adjudicatedBadge: string;
	dualVoiceOn: string;
	dualVoiceOff: string;
	playClash: string;
	toggleVerdictOpen: string;
	toggleVerdictHide: string;
	close: string;
	emptyHeading: string;
	emptyBody: string;
	claimInputPlaceholder: string;
	startArenaAction: string;
	advocateBench: string;
	criticBench: string;
	learnerBench: string;
	playRoleAudio: string;
	evidenceToggle: (count: number, open: boolean) => string;
	citeButton: string;
	citedButton: string;
	tensionPrefix: string;
	targetGroupLabel: string;
	targets: Record<ArenaTarget, string>;
	questionLabel: string;
	questionPlaceholder: string;
	interrogateAction: string;
	interrogatingBusy: string;
	micRecord: string;
	micStop: string;
	micTranscribing: string;
	micFallbackNotice: string;
	verdictHeading: string;
	verdictRulingLabel: string;
	verdictKinds: Record<EpistemicVerdictKind, { label: string; hint: string }>;
	refinedStatementLabel: string;
	refinedStatementPlaceholder: string;
	scopeConditionsLabel: string;
	scopeConditionPlaceholder: string;
	addCondition: string;
	quickAddConditionPrefix: string;
	rejectedFallaciesLabel: string;
	fallacyPlaceholder: string;
	addFallacy: string;
	quickAddFallacyPrefix: string;
	removeItem: string;
	commitToGraphLabel: string;
	commitVerdictAction: string;
	committingBusy: string;
	committedHeading: string;
}

const ARENA_COPY: Record<ArenaLocale, ArenaCopy> = {
	"zh-CN": {
		title: "正反辨析 · 理清成立条件",
		roundBadge: (round) => `第 ${round} 轮讨论`,
		unverifiedBadge: "来自资料·待确认",
		adjudicatedBadge: "已记下结论",
		dualVoiceOn: "语音已开",
		dualVoiceOff: "已静音",
		playClash: "连听正反两方",
		toggleVerdictOpen: "写下我的结论",
		toggleVerdictHide: "收起结论栏",
		close: "关闭",
		emptyHeading: "把容易搞混或有争议的说法摊开来看",
		emptyBody: "输入一条书上的结论或你拿不准的说法，一边讲它为什么对，另一边专门挑毛病、找反例，帮你理清它到底在什么条件下才成立。",
		claimInputPlaceholder: "输入一条想辨析的说法或资料结论…",
		startArenaAction: "开始辨析",
		advocateBench: "支持方 · 为什么成立",
		criticBench: "质疑方 · 反例与局限",
		learnerBench: "你的追问",
		playRoleAudio: "播放这段语音",
		evidenceToggle: (count, open) => (open ? `收起原文依据 (${count})` : `查看原文依据 (${count})`),
		citeButton: "拿这条去问",
		citedButton: "已选此条",
		tensionPrefix: "关键分歧点：",
		targetGroupLabel: "你想问哪一方",
		targets: {
			both: "两边一起问",
			advocate: "问支持方",
			critic: "问质疑方",
		},
		questionLabel: "继续追问（看看有没有漏掉的前提或例外情况）",
		questionPlaceholder: "例如：如果温度已经超过玻璃化转变点，这个规律还算数吗？",
		interrogateAction: "发送追问",
		interrogatingBusy: "正在回应…",
		micRecord: "语音提问",
		micStop: "说完了",
		micTranscribing: "正在转成文字…",
		micFallbackNotice: "当前没法使用麦克风，已切换为打字提问。",
		verdictHeading: "整理最终结论与成立条件",
		verdictRulingLabel: "你的判断",
		verdictKinds: {
			verified: { label: "确实成立", hint: "道理站得住脚，可以放心用" },
			conditional: { label: "有条件才成立", hint: "必须满足下面的前提条件才对" },
			refuted: { label: "站不住脚", hint: "以偏概全或推理有漏洞，不能采信" },
		},
		refinedStatementLabel: "更准确的表述",
		refinedStatementPlaceholder: "把话说严谨，去掉过度外推的部分…",
		scopeConditionsLabel: "在什么条件下才成立",
		scopeConditionPlaceholder: "添加一条限制条件（例如：只在凝胶化之前的液态阶段成立）…",
		addCondition: "添加条件",
		quickAddConditionPrefix: "+ 加上条件：",
		rejectedFallaciesLabel: "顺手排除的常见误区",
		fallacyPlaceholder: "记下容易踩坑的错误理解…",
		addFallacy: "添加误区",
		quickAddFallacyPrefix: "+ 记下误区：",
		removeItem: "删除",
		commitToGraphLabel: "把整理好的结论保存到知识图谱",
		commitVerdictAction: "保存结论",
		committingBusy: "正在保存…",
		committedHeading: "结论和成立条件已保存",
	},
	en: {
		title: "Weigh Both Sides",
		roundBadge: (round) => `Round ${round}`,
		unverifiedBadge: "From source · unconfirmed",
		adjudicatedBadge: "Conclusion Saved",
		dualVoiceOn: "Voice On",
		dualVoiceOff: "Muted",
		playClash: "Hear Both Sides",
		toggleVerdictOpen: "Write Conclusion",
		toggleVerdictHide: "Hide Conclusion",
		close: "Close",
		emptyHeading: "Test a Claim from Both Sides",
		emptyBody: "Enter a statement from your notes or readings. One side explains why it holds; the other pokes holes and finds edge cases so you can pin down when it is actually true.",
		claimInputPlaceholder: "Enter a claim or statement to examine…",
		startArenaAction: "Start Discussion",
		advocateBench: "Supporting Case · Why It Holds",
		criticBench: "Counter-Case · Limits & Exceptions",
		learnerBench: "Your Follow-up",
		playRoleAudio: "Play audio",
		evidenceToggle: (count, open) => (open ? `Hide Source Excerpts (${count})` : `Show Source Excerpts (${count})`),
		citeButton: "Quote",
		citedButton: "Quoted",
		tensionPrefix: "Key tension: ",
		targetGroupLabel: "Ask",
		targets: {
			both: "Ask Both",
			advocate: "Supporting Side",
			critic: "Counter Side",
		},
		questionLabel: "Follow up on hidden assumptions or edge cases",
		questionPlaceholder: "Ask either side — e.g., what happens once the system crosses the threshold?",
		interrogateAction: "Ask",
		interrogatingBusy: "Replying…",
		micRecord: "Speak",
		micStop: "Stop",
		micTranscribing: "Transcribing…",
		micFallbackNotice: "Microphone or local transcription unavailable; switched automatically to keyboard input.",
		verdictHeading: "Scoped Epistemic Verdict",
		verdictRulingLabel: "Epistemic Ruling",
		verdictKinds: {
			verified: { label: "Verified", hint: "Mechanism holds robustly within stated domain" },
			conditional: { label: "Conditional", hint: "Valid strictly under explicit scope conditions" },
			refuted: { label: "Refuted", hint: "Fails scrutiny due to confounders or fallacy" },
		},
		refinedStatementLabel: "Refined Proposition Statement",
		refinedStatementPlaceholder: "Write the precise, bounded proposition statement…",
		scopeConditionsLabel: "Scope Conditions",
		scopeConditionPlaceholder: "Add an explicit boundary condition (e.g., T < Tg steady-state)…",
		addCondition: "Add Scope",
		quickAddConditionPrefix: "+ Scope: ",
		rejectedFallaciesLabel: "Rejected Fallacies",
		fallacyPlaceholder: "Record a rejected confounder or over-generalization…",
		addFallacy: "Add Fallacy",
		quickAddFallacyPrefix: "+ Fallacy: ",
		removeItem: "Remove item",
		commitToGraphLabel: "Commit verified / conditional proposition to knowledge graph",
		commitVerdictAction: "Commit Scoped Verdict",
		committingBusy: "Committing…",
		committedHeading: "Scoped Verdict Committed",
	},
};

async function speakArenaRole(
	text: string,
	lang: string,
	role: Exclude<ArenaRole, "learner">,
	voice?: string,
): Promise<void> {
	if (!text.trim() || typeof window === "undefined") return;
	const speed = role === "critic" ? 1.04 : 0.96;
	try {
		const res = await fetch("/api/speech/tts", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ text, lang, speed, ...(voice ? { voice } : {}) }),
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
		// Fall back to browser speechSynthesis with distinct rate/pitch per counsel role.
	}
	if (typeof window !== "undefined" && "speechSynthesis" in window && typeof SpeechSynthesisUtterance !== "undefined") {
		const utterance = new SpeechSynthesisUtterance(text);
		utterance.lang = lang;
		utterance.rate = speed;
		utterance.pitch = role === "critic" ? 1.08 : 0.92;
		window.speechSynthesis.speak(utterance);
	}
}

export function EpistemicArena({
	initialNodeId,
	initialClaim,
	initialSourceId,
	nodes = [],
	chains = [],
	evidence: initialEvidence,
	onVerdictCommitted,
	onClose,
}: EpistemicArenaProps) {
	const { locale: rawLocale } = useI18n();
	const uiLocale: ArenaLocale = rawLocale === "zh-CN" ? "zh-CN" : "en";
	const copy = ARENA_COPY[uiLocale];

	const questionFieldId = useId();
	const refinedFieldId = useId();
	const scopeInputId = useId();
	const fallacyInputId = useId();
	const questionInputRef = useRef<HTMLTextAreaElement | null>(null);

	const buildLocalSeed = useCallback((): ArenaSession | null => {
		const hasInput = Boolean(
			initialClaim?.trim() ||
				initialSourceId?.trim() ||
				(initialNodeId && nodes.some((n) => n.id === initialNodeId)),
		);
		if (!hasInput) return null;
		return createArenaSession({
			id: `arena_local_${initialNodeId ?? initialSourceId ?? "claim"}`,
			claim: initialClaim,
			targetNodeId: initialNodeId,
			sourceId: initialSourceId,
			isUnverifiedSource: initialSourceId ? true : undefined,
			nodes,
			chains,
			evidence: initialEvidence,
			locale: uiLocale,
		});
	}, [initialClaim, initialSourceId, initialNodeId, nodes, chains, initialEvidence, uiLocale]);

	const [session, setSession] = useState<ArenaSession | null>(() => buildLocalSeed());
	const [seedClaimInput, setSeedClaimInput] = useState<string>(initialClaim ?? "");
	const [evidenceOpen, setEvidenceOpen] = useState<boolean>(true);
	const [verdictDrawerOpen, setVerdictDrawerOpen] = useState<boolean>(true);

	// Cross-examination state
	const [target, setTarget] = useState<ArenaTarget>("both");
	const [citedIds, setCitedIds] = useState<string[]>([]);
	const [questionDraft, setQuestionDraft] = useState<string>("");
	const [questionVia, setQuestionVia] = useState<"speech" | "typed">("typed");
	const [busy, setBusy] = useState<boolean>(false);
	const [error, setError] = useState<string | null>(null);
	const [dualTtsEnabled, setDualTtsEnabled] = useState<boolean>(false);

	// Scoped Verdict form state
	const [ruling, setRuling] = useState<EpistemicVerdictKind>("conditional");
	const [refinedStatement, setRefinedStatement] = useState<string>(() => session?.claim ?? initialClaim ?? "");
	const [scopeConditions, setScopeConditions] = useState<string[]>([]);
	const [scopeInput, setScopeInput] = useState<string>("");
	const [rejectedFallacies, setRejectedFallacies] = useState<string[]>([]);
	const [fallacyInput, setFallacyInput] = useState<string>("");
	const [commitToGraph, setCommitToGraph] = useState<boolean>(true);
	const [verdictErrors, setVerdictErrors] = useState<string[]>([]);

	// STT microphone state with graceful fallback
	const [recordingState, setRecordingState] = useState<"idle" | "recording" | "transcribing">("idle");
	const [micFallback, setMicFallback] = useState<boolean>(false);
	const mediaRecorderRef = useRef<MediaRecorder | null>(null);
	const mediaStreamRef = useRef<MediaStream | null>(null);

	const startArena = useCallback(
		async (params: { nodeId?: string; sourceId?: string; claim?: string }) => {
			setBusy(true);
			setError(null);
			try {
				const res = await fetch("/api/arena", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						action: "start",
						...params,
						locale: uiLocale,
						...(nodes.length > 0 ? { nodes, chains } : {}),
						...(initialEvidence ? { evidence: initialEvidence } : {}),
					}),
				});
				if (!res.ok) {
					const payload = (await res.json().catch(() => ({}))) as { error?: string };
					throw new Error(payload.error || `HTTP ${res.status}`);
				}
				const data = (await res.json()) as { session: ArenaSession };
				setSession(data.session);
				setRefinedStatement(data.session.claim);
				setScopeConditions([]);
				setRejectedFallacies([]);
				setVerdictErrors([]);
			} catch (err) {
				if (err instanceof TypeError) {
					const local = createArenaSession({
						id: `arena_local_${Date.now()}`,
						claim: params.claim,
						targetNodeId: params.nodeId,
						sourceId: params.sourceId,
						isUnverifiedSource: params.sourceId ? true : undefined,
						nodes,
						chains,
						evidence: initialEvidence,
						locale: uiLocale,
					});
					setSession(local);
					setRefinedStatement(local.claim);
				} else {
					setError(err instanceof Error ? err.message : String(err));
				}
			} finally {
				setBusy(false);
			}
		},
		[uiLocale, nodes, chains, initialEvidence],
	);

	// Auto-fetch from server when `initialNodeId` was passed without inline `nodes`.
	useEffect(() => {
		if (!session && initialNodeId && nodes.length === 0) {
			void startArena({ nodeId: initialNodeId, sourceId: initialSourceId, claim: initialClaim });
		}
	}, [session, initialNodeId, initialSourceId, initialClaim, nodes.length, startArena]);

	// Re-sync unopened local seed when UI locale switches before round 2.
	useEffect(() => {
		if (session && session.round === 1 && session.turns.length === 2 && session.locale !== uiLocale) {
			const reseeded = buildLocalSeed();
			if (reseeded) {
				setSession(reseeded);
				setRefinedStatement(reseeded.claim);
			}
		}
	}, [uiLocale, session, buildLocalSeed]);

	useEffect(() => {
		return () => {
			if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
				mediaRecorderRef.current.stop();
			}
			mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
		};
	}, []);

	const playLatestClash = useCallback(
		async (targetSession: ArenaSession) => {
			const adv = [...targetSession.turns].reverse().find((t) => t.speaker === "advocate");
			const crt = [...targetSession.turns].reverse().find((t) => t.speaker === "critic");
			if (adv) {
				await speakArenaRole(adv.text, targetSession.locale, "advocate", targetSession.advocateVoiceHint);
			}
			if (crt) {
				await speakArenaRole(crt.text, targetSession.locale, "critic", targetSession.criticVoiceHint);
			}
		},
		[],
	);

	const submitInterrogation = useCallback(async () => {
		if (!session || busy) return;
		const question = questionDraft.trim();
		if (!question) return;

		setBusy(true);
		setError(null);
		try {
			let updated: ArenaSession;
			try {
				const res = await fetch("/api/arena", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						action: "interrogate",
						sessionId: session.id,
						session,
						question,
						target,
						citedEvidenceIds: citedIds,
						via: questionVia,
					}),
				});
				if (!res.ok) {
					const payload = (await res.json().catch(() => ({}))) as { error?: string };
					throw new Error(payload.error || `HTTP ${res.status}`);
				}
				const data = (await res.json()) as { session: ArenaSession };
				updated = data.session;
			} catch (err) {
				if (err instanceof TypeError) {
					const det = interrogateArenaDeterministic(session, {
						question,
						target,
						citedEvidenceIds: citedIds,
					});
					updated = applyArenaInterrogation(session, {
						question,
						target,
						citedEvidenceIds: citedIds,
						via: questionVia,
						advocateReply: det.advocateReply,
						criticReply: det.criticReply,
						exposedTension: det.exposedTension,
					});
				} else {
					throw err;
				}
			}

			setSession(updated);
			setQuestionDraft("");
			setQuestionVia("typed");
			if (dualTtsEnabled) {
				void playLatestClash(updated);
			}
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	}, [session, busy, questionDraft, target, citedIds, questionVia, dualTtsEnabled, playLatestClash]);

	const addScopeConditionItem = useCallback((raw: string) => {
		const trimmed = raw.trim();
		if (!trimmed) return;
		setScopeConditions((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]));
		setVerdictErrors([]);
	}, []);

	const addFallacyItem = useCallback((raw: string) => {
		const trimmed = raw.trim();
		if (!trimmed) return;
		setRejectedFallacies((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]));
		setVerdictErrors([]);
	}, []);

	const submitScopedVerdict = useCallback(async () => {
		if (!session || busy) return;
		// Include any un-added text currently typed in scopeInput/fallacyInput so user never loses typed text!
		const mergedScopes = scopeInput.trim()
			? Array.from(new Set([...scopeConditions, scopeInput.trim()]))
			: scopeConditions;
		const mergedFallacies = fallacyInput.trim()
			? Array.from(new Set([...rejectedFallacies, fallacyInput.trim()]))
			: rejectedFallacies;

		const draftVerdict: Partial<ScopedEpistemicVerdict> = {
			verdict: ruling,
			refinedStatement,
			scopeConditions: mergedScopes,
			rejectedFallacies: mergedFallacies,
			...(session.targetNodeId ? { targetNodeId: session.targetNodeId } : {}),
		};

		const validation = validateScopedVerdict(draftVerdict, uiLocale);
		if (!validation.ok) {
			setVerdictErrors(validation.errors);
			return;
		}

		setVerdictErrors([]);
		setBusy(true);
		setError(null);

		try {
			let finalSession: ArenaSession;
			let committedNodeId: string | undefined;

			try {
				const res = await fetch("/api/arena", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						action: "verdict",
						sessionId: session.id,
						session,
						verdict: validation.value,
						commitToGraph,
					}),
				});
				if (!res.ok) {
					const payload = (await res.json().catch(() => ({}))) as { error?: string; errors?: string[] };
					if (payload.errors?.length) setVerdictErrors(payload.errors);
					throw new Error(payload.error || `HTTP ${res.status}`);
				}
				const data = (await res.json()) as {
					session: ArenaSession;
					verdict: ScopedEpistemicVerdict;
					committedNodeId?: string;
				};
				finalSession = data.session;
				committedNodeId = data.committedNodeId;
			} catch (err) {
				if (err instanceof TypeError) {
					committedNodeId =
						commitToGraph && validation.value.verdict !== "refuted"
							? validation.value.targetNodeId ?? `n_local_${session.id}`
							: undefined;
					finalSession = applyArenaVerdict(session, validation.value, { committedNodeId });
				} else {
					throw err;
				}
			}

			setScopeConditions(mergedScopes);
			setRejectedFallacies(mergedFallacies);
			setScopeInput("");
			setFallacyInput("");
			setSession(finalSession);
			onVerdictCommitted?.({
				session: finalSession,
				verdict: finalSession.verdict!,
				...(committedNodeId ? { committedNodeId } : {}),
			});
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	}, [
		session,
		busy,
		scopeInput,
		scopeConditions,
		fallacyInput,
		rejectedFallacies,
		ruling,
		refinedStatement,
		uiLocale,
		commitToGraph,
		onVerdictCommitted,
	]);

	const fallbackToKeyboard = useCallback(() => {
		setMicFallback(true);
		setRecordingState("idle");
		questionInputRef.current?.focus();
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
			fallbackToKeyboard();
			return;
		}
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
					form.set("audio", blob, "arena.webm");
					form.set("lang", session?.locale ?? uiLocale);
					const res = await fetch("/api/speech/stt", { method: "POST", body: form });
					if (!res.ok) {
						fallbackToKeyboard();
						return;
					}
					const data = (await res.json()) as { text?: string };
					if (data.text?.trim()) {
						setQuestionDraft((prev) => (prev ? `${prev} ${data.text!.trim()}` : data.text!.trim()));
						setQuestionVia("speech");
						setRecordingState("idle");
						questionInputRef.current?.focus();
					} else {
						setRecordingState("idle");
					}
				} catch {
					fallbackToKeyboard();
				}
			};
			recorder.start();
			setRecordingState("recording");
		} catch {
			fallbackToKeyboard();
		}
	}, [recordingState, fallbackToKeyboard, session?.locale, uiLocale]);

	const evidenceById = useMemo(
		() => new Map((session?.evidence ?? []).map((e) => [e.id, e])),
		[session],
	);

	const toggleCiteEvidence = useCallback((id: string) => {
		setCitedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
	}, []);

	return (
		<section
			data-testid="epistemic-arena"
			aria-label={copy.title}
			className="flex min-h-[36rem] w-full flex-col border border-border bg-background text-foreground rounded-lg overflow-hidden"
		>
			{/* Shared Top Bar */}
			<header className="flex min-h-[3.75rem] flex-wrap items-center justify-between gap-3 border-b border-border bg-background px-5 py-2.5">
				<div className="flex min-w-0 flex-wrap items-center gap-3">
					<ScaleIcon aria-hidden className="size-5 shrink-0 text-primary" />
					<h2 className="font-title truncate text-lg font-semibold text-foreground">
						{copy.title}
					</h2>
					{session && (
						<span
							data-testid="arena-round-chip"
							className="lh-phase-chip tabular-nums"
						>
							{copy.roundBadge(session.round)}
						</span>
					)}
					{session?.isUnverifiedSource && (
						<span
							data-testid="arena-unverified-badge"
							className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-semibold"
							style={{
								background: "color-mix(in srgb, var(--lh-open) 34%, var(--background))",
								color: "var(--lh-warning)",
							}}
						>
							<FileWarningIcon aria-hidden className="size-3.5" />
							{copy.unverifiedBadge}
						</span>
					)}
					{session?.status === "adjudicated" && (
						<span
							data-testid="arena-status-adjudicated"
							className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-semibold"
							style={{
								background: "color-mix(in srgb, var(--lh-thicket) 22%, var(--background))",
								color: "var(--lh-success)",
							}}
						>
							<CheckCircle2Icon aria-hidden className="size-3.5" />
							{copy.adjudicatedBadge}
						</span>
					)}
				</div>

				<div className="flex flex-wrap items-center gap-2">
					{session && (
						<>
							<button
								type="button"
								data-testid="arena-tts-toggle"
								aria-pressed={dualTtsEnabled}
								onClick={() => setDualTtsEnabled((v) => !v)}
								className="lh-button min-h-11 px-3 text-sm"
							>
								{dualTtsEnabled ? (
									<Volume2Icon aria-hidden className="size-4 text-primary" />
								) : (
									<VolumeXIcon aria-hidden className="size-4 text-muted-foreground" />
								)}
								<span>{dualTtsEnabled ? copy.dualVoiceOn : copy.dualVoiceOff}</span>
							</button>

							<button
								type="button"
								data-testid="arena-play-clash"
								onClick={() => void playLatestClash(session)}
								className="lh-button min-h-11 px-3 text-sm"
							>
								<PlayIcon aria-hidden className="size-4" />
								<span>{copy.playClash}</span>
							</button>

							<button
								type="button"
								data-testid="arena-verdict-toggle"
								aria-expanded={verdictDrawerOpen}
								onClick={() => setVerdictDrawerOpen((v) => !v)}
								className="lh-button min-h-11 px-3 text-sm"
							>
								<GavelIcon aria-hidden className="size-4 text-primary" />
								<span>
									{verdictDrawerOpen ? copy.toggleVerdictHide : copy.toggleVerdictOpen}
								</span>
							</button>
						</>
					)}

					{onClose && (
						<button
							type="button"
							data-testid="arena-close"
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
					<h3 className="text-base font-semibold text-foreground">{copy.emptyHeading}</h3>
					<p className="max-w-[65ch] text-sm leading-relaxed text-muted-foreground">
						{copy.emptyBody}
					</p>
					<form
						onSubmit={(e) => {
							e.preventDefault();
							if (seedClaimInput.trim()) {
								void startArena({ claim: seedClaimInput.trim(), sourceId: initialSourceId });
							}
						}}
						className="flex w-full max-w-2xl flex-wrap items-center gap-2"
					>
						<input
							type="text"
							data-testid="arena-seed-claim-input"
							value={seedClaimInput}
							onChange={(e) => setSeedClaimInput(e.target.value)}
							placeholder={copy.claimInputPlaceholder}
							className="lh-field min-h-11 flex-1 text-sm"
						/>
						<button
							type="button"
							disabled={busy || !seedClaimInput.trim()}
							onClick={() => {
								if (seedClaimInput.trim()) {
									void startArena({ claim: seedClaimInput.trim(), sourceId: initialSourceId });
								}
							}}
							className="lh-button lh-button-primary min-h-11"
						>
							{copy.startArenaAction}
						</button>
					</form>
					{error && (
						<p role="alert" className="text-sm text-destructive">
							{error}
						</p>
					)}
				</div>
			) : (
				<>
					{/* Seminar Counsel Bench: Advocate vs Critic Opening Stances */}
					<div
						data-testid="arena-counsel-bench"
						className="grid grid-cols-1 divide-y divide-border border-b border-border bg-card md:grid-cols-2 md:divide-x md:divide-y-0"
					>
						{/* Advocate Desk */}
						<div className="flex items-start justify-between gap-3 px-5 py-3.5">
							<div className="min-w-0">
								<div className="flex items-center gap-2">
									<ShieldCheckIcon
										aria-hidden
										className="size-4 shrink-0"
										style={{ color: "var(--lh-course-ink)" }}
									/>
									<h3 className="text-sm font-semibold text-foreground">
										{copy.advocateBench}
									</h3>
								</div>
								<p className="mt-1 max-w-[65ch] text-sm leading-relaxed text-muted-foreground">
									{session.advocatePosition}
								</p>
							</div>
							<button
								type="button"
								aria-label={`${copy.playRoleAudio} (${copy.advocateBench})`}
								onClick={() =>
									void speakArenaRole(
										session.advocatePosition,
										session.locale,
										"advocate",
										session.advocateVoiceHint,
									)
								}
								className="lh-icon-button min-h-11 min-w-11 shrink-0"
							>
								<Volume2Icon aria-hidden className="size-4" />
							</button>
						</div>

						{/* Critic Desk */}
						<div className="flex items-start justify-between gap-3 px-5 py-3.5">
							<div className="min-w-0">
								<div className="flex items-center gap-2">
									<TriangleAlertIcon
										aria-hidden
										className="size-4 shrink-0"
										style={{ color: "var(--lh-warning)" }}
									/>
									<h3 className="text-sm font-semibold text-foreground">
										{copy.criticBench}
									</h3>
								</div>
								<p className="mt-1 max-w-[65ch] text-sm leading-relaxed text-muted-foreground">
									{session.criticPosition}
								</p>
							</div>
							<button
								type="button"
								aria-label={`${copy.playRoleAudio} (${copy.criticBench})`}
								onClick={() =>
									void speakArenaRole(
										session.criticPosition,
										session.locale,
										"critic",
										session.criticVoiceHint,
									)
								}
								className="lh-icon-button min-h-11 min-w-11 shrink-0"
							>
								<Volume2Icon aria-hidden className="size-4" />
							</button>
						</div>
					</div>

					{/* Summonable Evidence Strip */}
					<div className="border-b border-border bg-background">
						<div className="flex items-center justify-between px-5 py-1.5">
							<button
								type="button"
								data-testid="arena-evidence-toggle"
								aria-expanded={evidenceOpen}
								onClick={() => setEvidenceOpen((v) => !v)}
								className="inline-flex min-h-11 items-center gap-2 text-sm font-medium text-foreground"
							>
								<BookOpenIcon aria-hidden className="size-4 text-primary" />
								<span className="tabular-nums">
									{copy.evidenceToggle(session.evidence.length, evidenceOpen)}
								</span>
							</button>
						</div>

						{evidenceOpen && session.evidence.length > 0 && (
							<ul
								data-testid="arena-evidence-list"
								className="divide-y divide-border border-t border-border bg-card"
							>
								{session.evidence.map((slice) => {
									const isCited = citedIds.includes(slice.id);
									return (
										<li
											key={slice.id}
											data-testid={`arena-evidence-${slice.id}`}
											className="flex flex-wrap items-center justify-between gap-3 px-5 py-2.5"
										>
											<div className="min-w-0 flex-1">
												<div className="flex flex-wrap items-center gap-2">
													<span className="text-sm font-semibold text-foreground">
														{slice.title}
													</span>
													<span
														className="text-xs font-medium"
														style={{
															color: slice.unverified
																? "var(--lh-warning)"
																: "var(--muted-foreground)",
														}}
													>
														{slice.sourceLabel}
													</span>
												</div>
												<p className="mt-0.5 max-w-[75ch] text-xs leading-relaxed text-muted-foreground">
													{slice.snippet}
												</p>
											</div>
											<button
												type="button"
												data-testid={`arena-cite-${slice.id}`}
												aria-pressed={isCited}
												onClick={() => toggleCiteEvidence(slice.id)}
												className={`lh-button min-h-11 px-3 text-xs ${
													isCited ? "lh-button-primary" : ""
												}`}
											>
												{isCited ? copy.citedButton : copy.citeButton}
											</button>
										</li>
									);
								})}
							</ul>
						)}
					</div>

					{/* Main Arena Body: Cross-Examination Stream + Scoped Verdict Drawer */}
					<div
						className={`grid flex-1 min-h-0 grid-cols-1 ${
							verdictDrawerOpen ? "lg:grid-cols-[minmax(0,1fr)_25rem]" : ""
						}`}
					>
						{/* Cross-Examination Stream & Input */}
						<div className="flex min-w-0 min-h-0 flex-col bg-background">
							<ol
								data-testid="arena-turns-list"
								className="flex-1 divide-y divide-border overflow-y-auto px-5"
							>
								{session.turns.map((turn, idx) => {
									const badgeStyle =
										turn.speaker === "advocate"
											? {
													background: "var(--lh-course-surface)",
													color: "var(--lh-course-ink)",
												}
											: turn.speaker === "critic"
												? {
														background: "color-mix(in srgb, var(--lh-open) 32%, var(--background))",
														color: "var(--lh-warning)",
													}
												: {
														background: "var(--secondary)",
														color: "var(--secondary-foreground)",
													};
									const roleLabel =
										turn.speaker === "advocate"
											? copy.advocateBench
											: turn.speaker === "critic"
												? copy.criticBench
												: copy.learnerBench;

									return (
										<li
											key={turn.id}
											data-testid={`arena-turn-${turn.speaker}-${idx}`}
											className="py-4"
										>
											<div className="flex flex-wrap items-center justify-between gap-2">
												<div className="flex flex-wrap items-center gap-2">
													<span className="text-xs font-semibold tabular-nums text-muted-foreground">
														R{turn.round}
													</span>
													<span
														className="lh-label rounded px-2 py-0.5 text-xs"
														style={badgeStyle}
													>
														{roleLabel}
													</span>
													{turn.citedEvidenceIds.map((evId) => {
														const ev = evidenceById.get(evId);
														if (!ev) return null;
														return (
															<span
																key={evId}
																className="text-xs text-muted-foreground"
															>
																[{ev.title}]
															</span>
														);
													})}
												</div>

												{turn.speaker !== "learner" && (
													<button
														type="button"
														aria-label={copy.playRoleAudio}
														onClick={() =>
															void speakArenaRole(
																turn.text,
																session.locale,
																turn.speaker as "advocate" | "critic",
																turn.speaker === "advocate"
																	? session.advocateVoiceHint
																	: session.criticVoiceHint,
															)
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

											{turn.exposedTension && (
												<p
													className="mt-2 max-w-[68ch] text-xs font-medium"
													style={{ color: "var(--lh-warning)" }}
												>
													{copy.tensionPrefix}
													{turn.exposedTension}
												</p>
											)}
										</li>
									);
								})}
							</ol>

							{/* Cross-Examination Composer */}
							<form
								onSubmit={(e) => {
									e.preventDefault();
									void submitInterrogation();
								}}
								className="border-t border-border bg-card px-5 py-3.5"
							>
								{micFallback && (
									<p
										role="status"
										data-testid="arena-mic-fallback"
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

								{/* Target Selector */}
								<div
									role="group"
									aria-label={copy.targetGroupLabel}
									className="mb-2.5 flex flex-wrap items-center gap-1.5"
								>
									{(["both", "advocate", "critic"] as const).map((opt) => (
										<button
											key={opt}
											type="button"
											data-testid={`arena-target-${opt}`}
											aria-pressed={target === opt}
											onClick={() => setTarget(opt)}
											className={`lh-button min-h-11 px-3 text-xs ${
												target === opt ? "lh-button-primary" : ""
											}`}
										>
											{copy.targets[opt]}
										</button>
									))}
								</div>

								<label htmlFor={questionFieldId} className="block text-sm font-medium text-foreground">
									{copy.questionLabel}
								</label>
								<textarea
									ref={questionInputRef}
									id={questionFieldId}
									data-testid="arena-question-input"
									rows={2}
									value={questionDraft}
									disabled={busy || recordingState === "transcribing"}
									placeholder={copy.questionPlaceholder}
									onChange={(e) => {
										setQuestionDraft(e.target.value);
										setQuestionVia("typed");
									}}
									onKeyDown={(e) => {
										if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && questionDraft.trim()) {
											e.preventDefault();
											void submitInterrogation();
										}
									}}
									className="lh-field mt-1.5 w-full resize-y text-sm leading-relaxed"
								/>

								<div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
									<button
										type="button"
										data-testid="arena-mic-button"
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

									<button
										type="button"
										data-testid="arena-interrogate-submit"
										disabled={busy || !questionDraft.trim()}
										onClick={() => void submitInterrogation()}
										className="lh-button lh-button-primary min-h-11 px-4"
									>
										{busy ? (
											<LoaderCircleIcon aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />
										) : (
											<SendIcon aria-hidden className="size-4" />
										)}
										<span>{busy ? copy.interrogatingBusy : copy.interrogateAction}</span>
									</button>
								</div>
							</form>
						</div>

						{/* Structured Scoped Verdict Drawer / Form */}
						{verdictDrawerOpen && (
							<aside
								data-testid="arena-verdict-drawer"
								className="flex min-w-0 min-h-0 flex-col gap-4 overflow-y-auto border-t border-border bg-background p-5 lg:border-t-0 lg:border-l"
							>
								<div className="flex items-center gap-2">
									<GavelIcon aria-hidden className="size-4 text-primary" />
									<h3 className="text-base font-semibold text-foreground">
										{copy.verdictHeading}
									</h3>
								</div>

								{session.status === "adjudicated" && session.verdict && (
									<div
										role="status"
										data-testid="arena-verdict-committed"
										className="border-y border-border px-3 py-2.5 text-sm"
										style={{
											background: "color-mix(in srgb, var(--lh-thicket) 16%, var(--background))",
										}}
									>
										<strong className="font-semibold" style={{ color: "var(--lh-success)" }}>
											{copy.committedHeading}
										</strong>
										<p className="mt-1 text-xs leading-relaxed text-foreground">
											{session.verdict.refinedStatement}
										</p>
									</div>
								)}

								{/* 1. Epistemic Ruling */}
								<fieldset className="space-y-1.5">
									<legend className="text-sm font-medium text-foreground">
										{copy.verdictRulingLabel}
									</legend>
									<div className="divide-y divide-border border-y border-border">
										{(["verified", "conditional", "refuted"] as const).map((kind) => {
											const active = ruling === kind;
											const accentColor =
												kind === "verified"
													? "var(--lh-success)"
													: kind === "conditional"
														? "var(--lh-warning)"
														: "var(--destructive)";
											return (
												<label
													key={kind}
													className="flex min-h-11 cursor-pointer items-center gap-2.5 py-2 text-sm"
												>
													<input
														type="radio"
														name="epistemic-ruling"
														data-testid={`arena-ruling-${kind}`}
														value={kind}
														checked={active}
														onChange={() => {
															setRuling(kind);
															setVerdictErrors([]);
														}}
														className="size-4 accent-primary"
													/>
													<span className="min-w-0">
														<span
															className="font-semibold"
															style={active ? { color: accentColor } : undefined}
														>
															{copy.verdictKinds[kind].label}
														</span>
														<span className="ml-2 text-xs text-muted-foreground">
															{copy.verdictKinds[kind].hint}
														</span>
													</span>
												</label>
											);
										})}
									</div>
								</fieldset>

								{/* 2. Refined Statement */}
								<div>
									<label htmlFor={refinedFieldId} className="block text-sm font-medium text-foreground">
										{copy.refinedStatementLabel}
									</label>
									<textarea
										id={refinedFieldId}
										data-testid="arena-refined-statement"
										rows={3}
										value={refinedStatement}
										placeholder={copy.refinedStatementPlaceholder}
										onChange={(e) => {
											setRefinedStatement(e.target.value);
											setVerdictErrors([]);
										}}
										className="lh-field mt-1.5 w-full resize-y text-sm leading-relaxed"
									/>
								</div>

								{/* 3. Scope Conditions */}
								<div>
									<label htmlFor={scopeInputId} className="block text-sm font-medium text-foreground">
										{copy.scopeConditionsLabel}
									</label>
									<div className="mt-1.5 flex items-center gap-1.5">
										<input
											id={scopeInputId}
											type="text"
											data-testid="arena-scope-input"
											value={scopeInput}
											placeholder={copy.scopeConditionPlaceholder}
											onChange={(e) => setScopeInput(e.target.value)}
											onKeyDown={(e) => {
												if (e.key === "Enter" && scopeInput.trim()) {
													e.preventDefault();
													addScopeConditionItem(scopeInput);
													setScopeInput("");
												}
											}}
											className="lh-field min-h-11 flex-1 text-sm"
										/>
										<button
											type="button"
											data-testid="arena-add-scope"
											onClick={() => {
												addScopeConditionItem(scopeInput);
												setScopeInput("");
											}}
											className="lh-button min-h-11 px-3 text-xs"
										>
											<PlusIcon aria-hidden className="size-4" />
											<span>{copy.addCondition}</span>
										</button>
									</div>

									{/* Quick-insert surfaced tensions */}
									{session.conflicts.length > 0 && (
										<div className="mt-2 flex flex-wrap gap-1.5">
											{session.conflicts.map((conf) => (
												<button
													key={conf.id}
													type="button"
													data-testid={`arena-quick-scope-${conf.id}`}
													onClick={() => addScopeConditionItem(conf.candidateScopeCondition)}
													className="lh-button min-h-11 px-2.5 text-left text-xs"
												>
													{copy.quickAddConditionPrefix}
													{conf.candidateScopeCondition}
												</button>
											))}
										</div>
									)}

									{scopeConditions.length > 0 && (
										<ul
											data-testid="arena-scope-list"
											className="mt-2 divide-y divide-border border-y border-border"
										>
											{scopeConditions.map((cond, idx) => (
												<li
													key={cond}
													className="flex items-center justify-between gap-2 py-1.5 text-xs text-foreground"
												>
													<span className="tabular-nums">
														{idx + 1}. {cond}
													</span>
													<button
														type="button"
														aria-label={copy.removeItem}
														onClick={() =>
															setScopeConditions((prev) => prev.filter((item) => item !== cond))
														}
														className="lh-icon-button min-h-11 min-w-11"
													>
														<Trash2Icon aria-hidden className="size-3.5" />
													</button>
												</li>
											))}
										</ul>
									)}
								</div>

								{/* 4. Rejected Fallacies */}
								<div>
									<label htmlFor={fallacyInputId} className="block text-sm font-medium text-foreground">
										{copy.rejectedFallaciesLabel}
									</label>
									<div className="mt-1.5 flex items-center gap-1.5">
										<input
											id={fallacyInputId}
											type="text"
											data-testid="arena-fallacy-input"
											value={fallacyInput}
											placeholder={copy.fallacyPlaceholder}
											onChange={(e) => setFallacyInput(e.target.value)}
											onKeyDown={(e) => {
												if (e.key === "Enter" && fallacyInput.trim()) {
													e.preventDefault();
													addFallacyItem(fallacyInput);
													setFallacyInput("");
												}
											}}
											className="lh-field min-h-11 flex-1 text-sm"
										/>
										<button
											type="button"
											data-testid="arena-add-fallacy"
											onClick={() => {
												addFallacyItem(fallacyInput);
												setFallacyInput("");
											}}
											className="lh-button min-h-11 px-3 text-xs"
										>
											<PlusIcon aria-hidden className="size-4" />
											<span>{copy.addFallacy}</span>
										</button>
									</div>

									{session.conflicts.length > 0 && (
										<div className="mt-2 flex flex-wrap gap-1.5">
											{session.conflicts.slice(0, 2).map((conf) => (
												<button
													key={`fal-${conf.id}`}
													type="button"
													onClick={() => addFallacyItem(conf.candidateFallacy)}
													className="lh-button min-h-11 px-2.5 text-left text-xs"
												>
													{copy.quickAddFallacyPrefix}
													{conf.candidateFallacy}
												</button>
											))}
										</div>
									)}

									{rejectedFallacies.length > 0 && (
										<ul
											data-testid="arena-fallacy-list"
											className="mt-2 divide-y divide-border border-y border-border"
										>
											{rejectedFallacies.map((fal, idx) => (
												<li
													key={fal}
													className="flex items-center justify-between gap-2 py-1.5 text-xs text-foreground"
												>
													<span className="tabular-nums">
														{idx + 1}. {fal}
													</span>
													<button
														type="button"
														aria-label={copy.removeItem}
														onClick={() =>
															setRejectedFallacies((prev) => prev.filter((item) => item !== fal))
														}
														className="lh-icon-button min-h-11 min-w-11"
													>
														<Trash2Icon aria-hidden className="size-3.5" />
													</button>
												</li>
											))}
										</ul>
									)}
								</div>

								{/* Commit toggle & Errors */}
								<label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
									<input
										type="checkbox"
										checked={commitToGraph}
										onChange={(e) => setCommitToGraph(e.target.checked)}
										className="size-4 accent-primary"
									/>
									<span>{copy.commitToGraphLabel}</span>
								</label>

								{verdictErrors.length > 0 && (
									<ul
										role="alert"
										data-testid="arena-verdict-errors"
										className="space-y-1 text-xs text-destructive"
									>
										{verdictErrors.map((msg) => (
											<li key={msg}>{msg}</li>
										))}
									</ul>
								)}

								<button
									type="button"
									data-testid="arena-commit-verdict"
									disabled={busy}
									onClick={() => void submitScopedVerdict()}
									className="lh-button lh-button-primary min-h-11 w-full"
								>
									<GavelIcon aria-hidden className="size-4" />
									<span>{busy ? copy.committingBusy : copy.commitVerdictAction}</span>
								</button>
							</aside>
						)}
					</div>
				</>
			)}
		</section>
	);
}
