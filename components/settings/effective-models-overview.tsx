"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { useSettingsSaved } from "@/components/settings-signal";
import { prettyModel } from "@/components/usage-format";
import type { ModelCatalogResponse, ModelServices } from "@/src/core";

export interface SpeechOverviewInput {
	healthy: boolean;
	installed?: boolean;
	engines?: string[];
	voxLoaded?: boolean;
	voxAvailable?: boolean;
}

export interface IllustrateOverviewInput {
	source?: string;
	model?: string;
	autoModel?: string | null;
	openaiKeyPresent?: boolean;
	envConfigured?: boolean;
}

export interface EffectiveModelOverviewRow {
	id: "strong" | "cheap" | "vision" | "language" | "visual" | "speechTidy" | "speech";
	scene: string;
	effective: string;
	detail?: string;
	scope: string;
	ready: boolean;
}

interface ProviderRef {
	id: string;
	name: string;
}

function formatModelPin(
	pin: { provider: string; id: string; thinkingLevel?: string } | null | undefined,
	providers: ReadonlyMap<string, string>,
): string | null {
	if (!pin?.provider || !pin?.id) return null;
	const normalized = pin.provider.trim().toLowerCase();
	const providerName = providers.get(pin.provider) ?? providers.get(normalized) ?? pin.provider;
	const suffix = pin.thinkingLevel ? ` · ${pin.thinkingLevel}` : "";
	return `${prettyModel(pin.id)}（${providerName}${suffix}）`;
}

/** Pure summary builder for the "Effective Models Across All Scenes" card. */
export function buildEffectiveModelOverview({
	catalog,
	defaults,
	providers = [],
	illustrate,
	speech,
	locale = "zh-CN",
}: {
	catalog?: Pick<ModelCatalogResponse, "slots" | "defaults"> | null;
	defaults?: ModelServices["defaults"] | null;
	providers?: readonly ProviderRef[];
	illustrate?: IllustrateOverviewInput | null;
	speech?: SpeechOverviewInput | null;
	locale?: string;
}): EffectiveModelOverviewRow[] {
	const zh = locale === "zh-CN";
	const providerNames = new Map<string, string>();
	for (const p of providers) {
		providerNames.set(p.id, p.name);
		providerNames.set(p.id.trim().toLowerCase(), p.name);
	}
	const slots = catalog?.slots;

	const strongPin = defaults?.teaching
		? { ...defaults.teaching }
		: slots?.strong
			? { ...slots.strong.model, thinkingLevel: slots.strong.thinkingLevel }
			: null;
	const strongLabel = formatModelPin(strongPin, providerNames);

	const cheapPin = slots?.cheap
		? { ...slots.cheap.model, thinkingLevel: slots.cheap.thinkingLevel }
		: defaults?.auxiliary
			? { ...defaults.auxiliary }
			: null;
	const cheapLabel = formatModelPin(cheapPin, providerNames);

	const visionPin = slots?.vision
		? { ...slots.vision.model, thinkingLevel: slots.vision.thinkingLevel }
		: null;
	const visionLabel = formatModelPin(visionPin, providerNames);

	const languagePin = defaults?.language ? { ...defaults.language } : null;
	const languageLabel = formatModelPin(languagePin, providerNames);

	const imageGenPin = defaults?.imageGeneration ? { ...defaults.imageGeneration } : null;
	const visualPin = defaults?.visual ? { ...defaults.visual } : null;
	const imageGenLabel =
		formatModelPin(imageGenPin, providerNames) ??
		(illustrate?.model?.trim()
			? `${prettyModel(illustrate.model.trim())}${illustrate.source ? `（${illustrate.source}）` : ""}`
			: illustrate?.autoModel
				? `${prettyModel(illustrate.autoModel)}（${zh ? "自动识别" : "auto"}）`
				: null);
	const visualLabel = formatModelPin(visualPin, providerNames);
	const combinedVisual =
		imageGenLabel && visualLabel && imageGenLabel !== visualLabel
			? (zh ? `配图 ${imageGenLabel} · 图示 ${visualLabel}` : `Image ${imageGenLabel} · Diagram ${visualLabel}`)
			: imageGenLabel ?? visualLabel;

	const speechTidyPin = defaults?.speechTidy ? { ...defaults.speechTidy } : null;
	const speechTidyLabel = formatModelPin(speechTidyPin, providerNames);

	const speechStt = speech?.healthy
		? (speech.engines?.includes("sensevoice")
			? (zh ? "SenseVoice 运行中" : "SenseVoice running")
			: (zh ? "本地识别运行中" : "Local STT running"))
		: speech?.installed
			? (zh ? "本地语音已安装未启动" : "Local speech stopped")
			: (zh ? "未启用本地识别（可用浏览器/Deepgram）" : "Local STT off (browser/Deepgram)");
	const speechTts = speech?.healthy
		? (speech.voxLoaded
			? (zh ? "VoxCPM2 已加载" : "VoxCPM2 loaded")
			: (zh ? "微软在线 / 本地按需朗读" : "Edge / local TTS on demand"))
		: (zh ? "微软在线 / 系统语音朗读" : "Edge / system TTS");

	return [
		{
			id: "strong",
			scene: zh ? "主对话 / 讲课（strong）" : "Main chat / teaching (strong)",
			effective: strongLabel ?? (zh ? "未配置" : "Not configured"),
			scope: zh ? "新开讲课、摸底、练习的默认主模型；单节会话内可临时切换" : "Default model for new teaching, probing, and practice sessions",
			ready: Boolean(strongLabel),
		},
		{
			id: "cheap",
			scene: zh ? "轻量与后台抽取（cheap）" : "Lightweight & extraction (cheap)",
			effective: cheapLabel ?? (strongLabel ? (zh ? `跟随主对话 · ${strongLabel}` : `Follows strong · ${strongLabel}`) : (zh ? "未配置" : "Not configured")),
			scope: zh ? "知识图谱抽取、审核、资料研究、轻复习出题与后台辅助任务" : "Graph extraction, auditing, research, quick-review prep, and helpers",
			ready: Boolean(cheapLabel || strongLabel),
		},
		{
			id: "vision",
			scene: zh ? "看图识图（vision）" : "Vision & PDF reading (vision)",
			effective: visionLabel ?? (strongLabel ? (zh ? `未单独指定（优先回退 ${strongLabel}）` : `Unset (falls back to ${strongLabel})`) : (zh ? "未配置" : "Not configured")),
			scope: zh ? "PDF 图表阅读、拍照/粘贴图片识别与视觉理解任务" : "PDF reading, pasted/uploaded images, and visual inspection",
			ready: Boolean(visionLabel || strongLabel),
		},
		{
			id: "language",
			scene: zh ? "语言学习（language）" : "Language learning (language)",
			effective: languageLabel ?? (strongLabel ? (zh ? `沿用主对话 · ${strongLabel}` : `Follows strong · ${strongLabel}`) : (zh ? "未配置" : "Not configured")),
			scope: zh ? "外语课程、情景口语角色扮演与表达纠偏" : "Language lessons, role-play dialogues, and phrasing coaching",
			ready: Boolean(languageLabel || strongLabel),
		},
		{
			id: "visual",
			scene: zh ? "配图生成（visual）" : "Illustrations & diagrams (visual)",
			effective: combinedVisual ?? (zh ? "自动选择可用图片/图示模型" : "Auto-selected image/diagram model"),
			scope: zh ? "课堂内「AI 配图」和概念示意图生成（下方「默认模型分配」与「AI 配图来源」可改）" : "Lesson AI illustrations and conceptual diagrams",
			ready: Boolean(combinedVisual || illustrate?.openaiKeyPresent || illustrate?.envConfigured),
		},
		{
			id: "speechTidy",
			scene: zh ? "语音整理（speechTidy）" : "Speech cleanup (speechTidy)",
			effective: speechTidyLabel ?? (zh ? "保留原始转录（未指定时不改写）" : "Keep raw transcript (no rewrite)"),
			scope: zh ? "本地语音转文字后的断句、标点与专业术语纠错" : "Punctuation and terminology cleanup after local dictation",
			ready: true,
		},
		{
			id: "speech",
			scene: zh ? "本地语音识别 / 朗读" : "Local speech STT / TTS",
			effective: `${speechStt} · ${speechTts}`,
			scope: zh ? "输入框语音听写、跟读评测与音频漫步朗读（可在「语音」页签启停）" : "Dictation, pronunciation practice, and audio-walk narration (Voice tab)",
			ready: Boolean(speech?.healthy),
		},
	];
}

export function EffectiveModelsOverview({
	onSpeechStatus,
}: {
	onSpeechStatus?: (status: SpeechOverviewInput) => void;
} = {}) {
	const { locale } = useI18n();
	const zh = locale === "zh-CN";
	const [catalog, setCatalog] = useState<ModelCatalogResponse | null>(null);
	const [defaults, setDefaults] = useState<ModelServices["defaults"] | null>(null);
	const [providers, setProviders] = useState<ProviderRef[]>([]);
	const [illustrate, setIllustrate] = useState<IllustrateOverviewInput | null>(null);
	const [speech, setSpeech] = useState<SpeechOverviewInput | null>(null);
	const [loading, setLoading] = useState(true);
	const [initialized, setInitialized] = useState(false);
	const onSpeechStatusRef = useRef(onSpeechStatus);
	onSpeechStatusRef.current = onSpeechStatus;

	const load = useCallback(async () => {
		setLoading(true);
		const safeJson = async <T,>(url: string): Promise<{ ok: boolean; body: T | null }> => {
			try {
				const res = await fetch(url, { cache: "no-store" });
				if (!res.ok) return { ok: false, body: null };
				return { ok: true, body: (await res.json()) as T };
			} catch {
				return { ok: false, body: null };
			}
		};
		const [modelsRes, servicesRes, illustrateRes, speechHealthRes, speechSetupRes] = await Promise.all([
			safeJson<ModelCatalogResponse>("/api/models"),
			safeJson<{ providers?: ProviderRef[]; defaults?: ModelServices["defaults"] }>("/api/model-services"),
			safeJson<IllustrateOverviewInput>("/api/illustrate/config"),
			safeJson<{ ok?: boolean; status?: { tts?: { voxcpm2?: { loaded?: boolean; available?: boolean } } } }>("/api/speech/health"),
			safeJson<{ installed?: boolean; running?: boolean; engines?: string[] }>("/api/speech/setup"),
		]);
		setCatalog(modelsRes.body);
		setDefaults(servicesRes.body?.defaults ?? null);
		setProviders(servicesRes.body?.providers ?? []);
		setIllustrate(illustrateRes.body);
		const nextSpeech: SpeechOverviewInput = {
			healthy: speechHealthRes.ok && speechHealthRes.body?.ok !== false,
			installed: speechSetupRes.body?.installed,
			engines: speechSetupRes.body?.engines,
			voxLoaded: speechHealthRes.body?.status?.tts?.voxcpm2?.loaded,
			voxAvailable: speechHealthRes.body?.status?.tts?.voxcpm2?.available,
		};
		setSpeech(nextSpeech);
		onSpeechStatusRef.current?.(nextSpeech);
		setInitialized(true);
		setLoading(false);
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	useSettingsSaved((section) => {
		if (section === "models" || section === "keys" || section === "illustrate" || section === "antigravity") {
			void load();
		}
	});

	const rows = initialized
		? buildEffectiveModelOverview({ catalog, defaults, providers, illustrate, speech, locale })
		: [];

	return (
		<section
			data-testid="effective-models-overview"
			className="mb-5 rounded-lg border border-border bg-muted/20 p-4"
		>
			<div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
				<div>
					<h3 className="font-ui text-sm font-semibold text-foreground">
						{zh ? "当前各场景生效模型总览" : "Effective models across all scenes"}
					</h3>
					<p className="mt-0.5 text-xs text-muted-foreground">
						{zh
							? "一页看清对话、抽取、看图、配图与语音实际生效的模型及影响范围；切换槽位请看下方「默认模型分配」或「智能体」页签。"
							: "See which model is active for each task and what switching it affects."}
					</p>
				</div>
				{loading && initialized && (
					<span className="text-xs text-muted-foreground">
						{zh ? "正在刷新…" : "Refreshing…"}
					</span>
				)}
			</div>
			{!initialized ? (
				<div
					role="status"
					data-testid="effective-models-loading"
					className="flex items-center gap-2 rounded-md border border-border/70 bg-card/80 px-3 py-4 text-xs text-muted-foreground"
				>
					<span aria-hidden className="size-2 shrink-0 animate-pulse rounded-full bg-muted-foreground/50" />
					<span>{zh ? "正在读取当前配置…" : "Loading active configuration…"}</span>
				</div>
			) : (
				<div className="divide-y divide-border/70 rounded-md border border-border/70 bg-card/80">
					{rows.map((row) => (
						<div
							key={row.id}
							data-testid={`effective-scene-${row.id}`}
							className="grid gap-1 px-3 py-2 text-xs sm:grid-cols-[12rem_minmax(0,1fr)] sm:items-start sm:gap-3"
						>
							<div className="flex items-center gap-1.5 font-medium text-foreground">
								<span
									aria-hidden
									className={`size-1.5 shrink-0 rounded-full ${row.ready ? "bg-success" : "bg-muted-foreground/40"}`}
								/>
								<span>{row.scene}</span>
							</div>
							<div className="min-w-0 space-y-0.5">
								<div className="break-words font-medium text-foreground">{row.effective}</div>
								<div className="text-[11px] leading-snug text-muted-foreground">{row.scope}</div>
							</div>
						</div>
					))}
				</div>
			)}
		</section>
	);
}
