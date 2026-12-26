/**
 * LEAP #6 — HANDS-FREE AUDIO WALK (pure browser-safe core).
 *
 * Plans dual-host audio-walk episodes ("Host A · 主讲领航员" + "Host B · 追问搭档")
 * over due/weak FSRS reasoning chains and unread/unverified library documents,
 * enforces the 2–3 dialogue segments per interactive checkpoint cadence, maps
 * distinct local voices, and provides rich deterministic episode generation and
 * checkpoint scaffolding/evaluation when model slots are unconfigured.
 */

import type { GraphChain, GraphNode } from "./contracts/graph.ts";
import type { RecallDocument } from "./recall.ts";
import { tokenize } from "./recall.ts";
import type { ReviewGrade, ReviewItem, ReviewMissClass, ReviewSnapshot } from "./review.ts";
import { graphAliases } from "./graph-refactor.ts";

export type WalkLocale = "zh-CN" | "en";
export type WalkHostId = "hostA" | "hostB";

export interface WalkHostSpec {
	id: WalkHostId;
	gender: "f" | "m";
	label: Record<WalkLocale, string>;
	shortName: Record<WalkLocale, string>;
}

export const WALK_HOSTS: readonly [WalkHostSpec, WalkHostSpec] = [
	{
		id: "hostA",
		gender: "f",
		label: {
			"zh-CN": "讲解人",
			en: "Explainer",
		},
		shortName: {
			"zh-CN": "讲解人",
			en: "Explainer",
		},
	},
	{
		id: "hostB",
		gender: "m",
		label: {
			"zh-CN": "提问搭档",
			en: "Questioner",
		},
		shortName: {
			"zh-CN": "提问搭档",
			en: "Questioner",
		},
	},
] as const;

export const DEFAULT_WALK_VOICES: Readonly<Record<"zh" | "en", Record<WalkHostId, string>>> = {
	zh: { hostA: "zf_xiaobei", hostB: "zm_yunjian" },
	en: { hostA: "af_heart", hostB: "am_michael" },
};

const FRIENDLY_VOICE_LABELS: Readonly<Record<string, Record<WalkLocale, string>>> = {
	zf_xiaobei: { "zh-CN": "晓贝（女声）", en: "Xiaobei (Female)" },
	zf_xiaoni: { "zh-CN": "晓妮（女声）", en: "Xiaoni (Female)" },
	zf_xiaoxiao: { "zh-CN": "晓晓（女声）", en: "Xiaoxiao (Female)" },
	zf_xiaoyi: { "zh-CN": "晓伊（女声）", en: "Xiaoyi (Female)" },
	zm_yunjian: { "zh-CN": "云健（男声）", en: "Yunjian (Male)" },
	zm_yunxi: { "zh-CN": "云希（男声）", en: "Yunxi (Male)" },
	zm_yunxia: { "zh-CN": "云夏（男声）", en: "Yunxia (Male)" },
	zm_yunyang: { "zh-CN": "云扬（男声）", en: "Yunyang (Male)" },
	"warm-female": { "zh-CN": "温柔女声", en: "Warm Female" },
	"clear-male": { "zh-CN": "沉稳男声", en: "Clear Male" },
	"calm-narrator": { "zh-CN": "舒缓女声", en: "Calm Narrator" },
	"deep-narrator": { "zh-CN": "浑厚男声", en: "Deep Narrator" },
	"bright-female": { "zh-CN": "明快女声", en: "Bright Female" },
	"friendly-male": { "zh-CN": "亲切男声", en: "Friendly Male" },
	"news-female": { "zh-CN": "播音女声", en: "News Female" },
	"soft-guide": { "zh-CN": "轻柔引导", en: "Soft Guide" },
};

export function formatWalkVoiceLabel(
	voiceId: string,
	voices: readonly WalkVoiceDescriptor[],
	locale: WalkLocale = "zh-CN",
): string {
	const found = voices.find((v) => v.id === voiceId);
	if (found?.name && found.name.trim()) return found.name.trim();
	const mapped = FRIENDLY_VOICE_LABELS[voiceId];
	if (mapped) return mapped[locale];
	if (voiceId.startsWith("edge:")) {
		const raw = voiceId.slice("edge:".length).replace(/MultilingualNeural$|Neural$/, "");
		const parts = raw.split("-");
		const speaker = parts.at(-1) ?? raw;
		return locale === "zh-CN" ? `Edge · ${speaker}` : `Edge · ${speaker}`;
	}
	const kokoro = /^[a-z]([fm])_([a-z0-9]+)$/i.exec(voiceId);
	if (kokoro) {
		const name = kokoro[2]![0]!.toUpperCase() + kokoro[2]!.slice(1);
		if (locale === "zh-CN") return `${name}（${kokoro[1] === "f" ? "女声" : "男声"}）`;
		return `${name} (${kokoro[1] === "f" ? "Female" : "Male"})`;
	}
	return voiceId;
}

export interface WalkVoiceDescriptor {
	id: string;
	engine: string;
	lang: readonly string[];
	description: string;
	custom?: boolean;
	name?: string;
}

function detectVoiceGender(voice: WalkVoiceDescriptor): "f" | "m" | undefined {
	const text = `${voice.id} ${voice.description}`.toLowerCase();
	if (/female|woman|feminine|女|^[a-z]f_/.test(text)) return "f";
	if (/\bmale\b|\bman\b|masculine|男|^[a-z]m_/.test(text)) return "m";
	return undefined;
}

/**
 * Assign two distinct local TTS voices (Kokoro, VoxCPM2 preset, or custom `my-*`)
 * to Host A and Host B so the dialogue always sounds like two distinct speakers.
 */
export function assignWalkHostVoices(
	voices: readonly WalkVoiceDescriptor[],
	lang: string,
	overrides?: Partial<Record<WalkHostId, string>>,
): Record<WalkHostId, string> {
	const base: "zh" | "en" = lang.toLowerCase().startsWith("zh") ? "zh" : "en";
	const fallback = DEFAULT_WALK_VOICES[base];
	const matching = voices.filter((v) =>
		v.custom || v.lang.some((tag) => tag.toLowerCase().split("-")[0] === base),
	);
	if (matching.length === 0) {
		const a = overrides?.hostA || fallback.hostA;
		const b = overrides?.hostB && overrides.hostB !== a
			? overrides.hostB
			: (fallback.hostB !== a ? fallback.hostB : (base === "zh" ? "zf_xiaoxiao" : "bf_emma"));
		return { hostA: a, hostB: b };
	}

	const byId = new Map(matching.map((v) => [v.id, v]));
	const pickA = (overrides?.hostA && byId.has(overrides.hostA))
		? overrides.hostA
		: (byId.has(fallback.hostA)
			? fallback.hostA
			: (matching.find((v) => !v.custom && detectVoiceGender(v) === "f")?.id ?? matching[0]!.id));

	const pickB = (overrides?.hostB && overrides.hostB !== pickA && byId.has(overrides.hostB))
		? overrides.hostB
		: (fallback.hostB !== pickA && byId.has(fallback.hostB)
			? fallback.hostB
			: (matching.find((v) => v.id !== pickA && !v.custom && detectVoiceGender(v) === "m")?.id
				?? matching.find((v) => v.id !== pickA)?.id
				?? fallback.hostB));

	return { hostA: pickA, hostB: pickB };
}

export interface WalkLibraryPassage {
	id: string;
	title: string;
	filePath?: string;
	snippet: string;
	unverified: true;
}

export interface WalkStopCandidate {
	id: string;
	kind: "chain" | "library";
	urgency: number;
	reason: "due" | "weak" | "new" | "graph" | "unverified_source";
	targetNodeIds: string[];
	conclusion?: { id: string; name: string; statement: string };
	premises: Array<{ id: string; name: string; statement: string }>;
	chainId?: string;
	source?: WalkLibraryPassage;
}

export function graphRouteWalkCandidates(ids: readonly string[], nodes: readonly GraphNode[], chains: readonly GraphChain[]): WalkStopCandidate[] {
	const byId = new Map(nodes.map((node) => [node.id, node]));
	const aliases = graphAliases(nodes);
	const incoming = Map.groupBy(chains, ({ conclusion }) => conclusion);
	const pick = ({ id, name, statement }: GraphNode) => ({ id, name, statement });
	return [...new Set(ids.map((id) => aliases.get(id) ?? id))].flatMap((id) => {
		const node = byId.get(id);
		if (!node) return [];
		const chain = incoming.get(id)?.[0];
		const premises = chain?.premises.flatMap((id) => {
			const premise = byId.get(id);
			return premise ? [pick(premise)] : [];
		}) ?? [];
		return [{ id: node.id, kind: "chain", reason: "graph", urgency: 0, conclusion: pick(node),
			targetNodeIds: [node.id], premises, chainId: chain?.id }];
	});
}

export interface WalkDialogueSegment {
	id: string;
	kind: "dialogue";
	speaker: WalkHostId;
	text: string;
	stopId: string;
	lang: string;
	unverifiedSource?: boolean;
}

export interface WalkCheckpointSegment {
	id: string;
	kind: "checkpoint";
	controlNumber: number;
	speaker: WalkHostId;
	question: string;
	stopId: string;
	lang: string;
	targetNodeIds: string[];
	chainId?: string;
	sourceRef?: WalkLibraryPassage;
	expectedKeyPoints: string[];
	scaffoldHint: string;
	modelExplanation: string;
}

export type WalkSegment = WalkDialogueSegment | WalkCheckpointSegment;

export interface WalkEpisode {
	id: string;
	title: string;
	locale: WalkLocale;
	speechLang: "zh" | "en";
	createdAt: string;
	generatedBy: "model" | "deterministic";
	dueChainCount: number;
	unverifiedSourceCount: number;
	hosts: readonly [WalkHostSpec, WalkHostSpec];
	segments: WalkSegment[];
}

export interface WalkOverviewStats {
	dueReviewCount: number;
	weakCount: number;
	dueChainCount: number;
	unverifiedSourceCount: number;
	totalPropositions: number;
}

export interface WalkOverview {
	stats: WalkOverviewStats;
	candidates: WalkStopCandidate[];
	hosts: readonly [WalkHostSpec, WalkHostSpec];
	hasConfiguredModel: boolean;
}

export interface WalkPlanInput {
	propositions: readonly GraphNode[];
	chains: readonly GraphChain[];
	review: Pick<ReviewSnapshot, "dueReviews" | "dueNew" | "needsTeaching" | "overconfident">;
	libraryDocuments?: readonly RecallDocument[];
	practicedSourcePaths?: ReadonlySet<string>;
	maxStops?: number;
}

function containsCjk(text: string): boolean {
	return /[\u3400-\u9fff]/.test(text);
}

function cleanSnippet(raw: string, maxChars = 220): string {
	const flat = raw.replace(/```[\s\S]*?```/g, " ").replace(/[#>*_`~[\]]+/g, " ").replace(/\s+/g, " ").trim();
	if (flat.length <= maxChars) return flat;
	return `${flat.slice(0, maxChars).trimEnd()}…`;
}

/**
 * Select and rank the strongest walk stops from due/weak FSRS chains and
 * unread/unverified library documents.
 */
export function planWalkCandidates(input: WalkPlanInput): {
	candidates: WalkStopCandidate[];
	stats: WalkOverviewStats;
} {
	const maxStops = Math.max(1, input.maxStops ?? 5);
	const nodeById = new Map(input.propositions.map((n) => [n.id, n]));
	const chainsByConclusion = new Map<string, GraphChain[]>();
	for (const chain of input.chains) {
		const list = chainsByConclusion.get(chain.conclusion) ?? [];
		list.push(chain);
		chainsByConclusion.set(chain.conclusion, list);
	}

	const priorityMap = new Map<string, { score: number; reason: WalkStopCandidate["reason"]; item?: ReviewItem }>();
	for (const item of input.review.needsTeaching) {
		priorityMap.set(item.id, { score: 100 - (item.retrievability ?? 0) * 20, reason: "weak", item });
	}
	for (const item of input.review.overconfident) {
		const prev = priorityMap.get(item.id);
		const score = 95 - (item.retrievability ?? 0) * 15;
		if (!prev || score > prev.score) priorityMap.set(item.id, { score, reason: "weak", item });
	}
	for (const item of input.review.dueReviews) {
		if (!priorityMap.has(item.id)) {
			priorityMap.set(item.id, { score: 85 - (item.retrievability ?? 0.5) * 30, reason: "due", item });
		}
	}
	for (const item of input.review.dueNew) {
		if (!priorityMap.has(item.id)) {
			priorityMap.set(item.id, { score: 60, reason: "new", item });
		}
	}

	const chainCandidates: WalkStopCandidate[] = [];
	const usedNodes = new Set<string>();

	const nodeRank = (n: GraphNode): number => {
		const baseScore = priorityMap.get(n.id)?.score ?? 20;
		const chainCount = chainsByConclusion.get(n.id)?.length ?? 0;
		const maxPremises = Math.max(0, ...(chainsByConclusion.get(n.id) ?? []).map((c) => c.premises.length));
		return baseScore + (chainCount > 0 ? 12 + Math.min(6, maxPremises * 2) : 0);
	};

	const rankedNodes = [...input.propositions].sort((a, b) => {
		return nodeRank(b) - nodeRank(a) || b.createdAt.localeCompare(a.createdAt);
	});

	for (const node of rankedNodes) {
		if (usedNodes.has(node.id)) continue;
		const priority = priorityMap.get(node.id);
		const chains = chainsByConclusion.get(node.id) ?? [];
		const bestChain = chains.find((c) => c.premises.every((pid) => nodeById.has(pid))) ?? chains[0];
		const premises = (bestChain?.premises ?? [])
			.map((pid) => nodeById.get(pid))
			.filter((n): n is GraphNode => n !== undefined)
			.map((n) => ({ id: n.id, name: n.name, statement: n.statement }));

		// Boost nodes that participate in an explicit multi-step reasoning chain.
		const chainBonus = premises.length > 0 ? 12 : 0;
		const urgency = (priority?.score ?? 25) + chainBonus;
		const reason = priority?.reason ?? "graph";

		usedNodes.add(node.id);
		for (const p of premises) usedNodes.add(p.id);

		chainCandidates.push({
			id: `stop_${node.id}`,
			kind: "chain",
			urgency,
			reason,
			targetNodeIds: [node.id, ...premises.slice(0, 1).map((p) => p.id)],
			conclusion: { id: node.id, name: node.name, statement: node.statement },
			premises,
			...(bestChain ? { chainId: bestChain.id } : {}),
		});
	}

	// Collect unread/unverified library source documents.
	const practicedPaths = input.practicedSourcePaths ?? new Set<string>();
	const seenSourceGroups = new Set<string>();
	const libraryCandidates: WalkStopCandidate[] = [];
	for (const doc of input.libraryDocuments ?? []) {
		if (doc.kind !== "source") continue;
		const filePath = doc.location && "filePath" in doc.location ? doc.location.filePath : undefined;
		const groupKey = filePath ?? doc.groupId ?? doc.title;
		if (seenSourceGroups.has(groupKey)) continue;
		const snippet = cleanSnippet(doc.text, 220);
		if (snippet.length < 24) continue;
		seenSourceGroups.add(groupKey);
		const isUnread = !filePath || !practicedPaths.has(filePath);
		libraryCandidates.push({
			id: `stop_lib_${doc.id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24)}`,
			kind: "library",
			urgency: isUnread ? 78 : 45,
			reason: "unverified_source",
			targetNodeIds: [],
			premises: [],
			source: {
				id: doc.id,
				title: doc.title,
				...(filePath ? { filePath } : {}),
				snippet,
				unverified: true,
			},
		});
	}

	// Interleave top due/weak FSRS chains with at least 1 unverified library source when available.
	const selected: WalkStopCandidate[] = [];
	const dueOrWeakChains = chainCandidates.filter((c) => c.reason === "due" || c.reason === "weak" || c.reason === "new");
	const poolChains = dueOrWeakChains.length > 0 ? dueOrWeakChains : chainCandidates;

	const reserveLibrarySlot = libraryCandidates.length > 0 && maxStops >= 2 ? 1 : 0;
	const chainBudget = Math.max(0, maxStops - reserveLibrarySlot);

	for (const c of poolChains.slice(0, chainBudget)) {
		selected.push(c);
	}
	for (const lib of libraryCandidates) {
		if (selected.length >= maxStops) break;
		selected.push(lib);
	}
	for (const c of poolChains.slice(chainBudget)) {
		if (selected.length >= maxStops) break;
		selected.push(c);
	}

	return {
		candidates: selected,
		stats: {
			dueReviewCount: input.review.dueReviews.length + input.review.dueNew.length,
			weakCount: input.review.needsTeaching.length + input.review.overconfident.length,
			dueChainCount: dueOrWeakChains.length,
			unverifiedSourceCount: libraryCandidates.length,
			totalPropositions: input.propositions.length,
		},
	};
}

/**
 * Enforce the audio-walk cadence invariant: every `checkpoint` segment is
 * preceded by 2–3 `dialogue` segments so the hosts build context without
 * droning on passively or quizzing cold.
 */
export function normalizeWalkSegments(segments: readonly WalkSegment[], locale: WalkLocale = "zh-CN"): WalkSegment[] {
	const result: WalkSegment[] = [];
	let dialogueRun = 0;
	let controlNumber = 0;

	for (const seg of segments) {
		if (seg.kind === "dialogue") {
			if (dialogueRun >= 3) {
				// Merge excess dialogue into the 3rd turn so cadence stays crisp at 2-3 turns per checkpoint.
				const prev = result[result.length - 1];
				if (prev && prev.kind === "dialogue") {
					result[result.length - 1] = { ...prev, text: `${prev.text} ${seg.text}`.trim() };
					continue;
				}
			}
			result.push(seg);
			dialogueRun++;
			continue;
		}

		// Ensure at least 2 dialogue turns precede every checkpoint.
		while (dialogueRun < 2) {
			const speaker: WalkHostId = dialogueRun % 2 === 0 ? "hostA" : "hostB";
			const bridgeText = locale === "zh-CN"
				? (speaker === "hostA"
					? "我们先把这条推理链里的核心条件理清楚，看看它为什么成立。"
					: "没错，最关键的是前提之间怎么一步步扣在一起，而不是只记结论。")
				: (speaker === "hostA"
					? "Let us anchor the key condition on this route leg first so the mechanism is clear."
					: "Right—what matters is how the premises lock together rather than memorizing the headline.");
			result.push({
				id: `${seg.id}_pad_${dialogueRun + 1}`,
				kind: "dialogue",
				speaker,
				text: bridgeText,
				stopId: seg.stopId,
				lang: seg.lang,
			});
			dialogueRun++;
		}

		controlNumber++;
		result.push({ ...seg, controlNumber });
		dialogueRun = 0;
	}

	return result;
}

function extractKeyPhrases(texts: readonly string[]): string[] {
	const out: string[] = [];
	for (const raw of texts) {
		const cleaned = raw.replace(/[。！？；.!?;:()[\]""'']/g, " ").trim();
		if (cleaned) out.push(cleaned);
	}
	return out.slice(0, 4);
}

/**
 * Deterministic dual-host episode builder over real FSRS chains and library
 * documents. Used when model slots are unconfigured or offline so `/walk`
 * always works out of the box with truthful provenance.
 */
export function buildDeterministicWalkEpisode(input: {
	candidates: readonly WalkStopCandidate[];
	locale: WalkLocale;
	episodeId?: string;
	nowIso?: string;
}): WalkEpisode {
	const { locale } = input;
	const zh = locale === "zh-CN";
	const episodeId = input.episodeId ?? `walk_${Date.now().toString(36)}`;
	const nowIso = input.nowIso ?? new Date().toISOString();

	const firstSample = input.candidates[0]?.conclusion?.statement
		?? input.candidates[0]?.source?.snippet
		?? "";
	const speechLang: "zh" | "en" = zh || containsCjk(firstSample) ? "zh" : "en";

	if (input.candidates.length === 0) {
		const stopId = "stop_starter";
		const starterSegments: WalkSegment[] = zh
			? [
				{
					id: `${episodeId}_seg_1`,
					kind: "dialogue",
					speaker: "hostA",
					stopId,
					lang: "zh",
					text: "欢迎来到漫步伴学电台。当前你的知识图谱还没有到期的复习链，我们先用一段热身路线熟悉免手控问答节奏。",
				},
				{
					id: `${episodeId}_seg_2`,
					kind: "dialogue",
					speaker: "hostB",
					stopId,
					lang: "zh",
					text: "在平时散步时，我们会把图谱里的前提链和资料库中标为外部资料待核验的片段串成双人对谈。只要两个前提共同推出结论，漏掉任何一个隐含条件都可能让推论失效。",
				},
				{
					id: `${episodeId}_chk_1`,
					kind: "checkpoint",
					controlNumber: 1,
					speaker: "hostB",
					stopId,
					lang: "zh",
					question: "热身检查点：如果一份未核验的外部资料只给出了实验结论，却没有说明边界条件，你在采纳进知识图谱前应该先追问什么？",
					targetNodeIds: [],
					expectedKeyPoints: ["前提", "边界条件", "机制", "核验"],
					scaffoldHint: "试着从“结论依赖哪些隐含前提”以及“换一个温度、尺度或场景还会不会成立”这两个角度回答。",
					modelExplanation: "应当先追问支撑该结论的隐含前提、作用机制以及适用边界条件，核验这些前提在目标场景下是否同时满足，而不是直接把口号式结论当作普适定理。",
				},
				{
					id: `${episodeId}_outro`,
					kind: "dialogue",
					speaker: "hostA",
					stopId,
					lang: "zh",
					text: "热身路线完成。完成一节讲课或导入学习资料后，再来开启漫步电台，路上聊通的命题就会直接在知识图谱中点亮排期。",
				},
			]
			: [
				{
					id: `${episodeId}_seg_1`,
					kind: "dialogue",
					speaker: "hostA",
					stopId,
					lang: "en",
					text: "Welcome to Audio Walk. No FSRS review chains are due yet, so let us run a quick warm-up leg to practice hands-free checkpoint reasoning.",
				},
				{
					id: `${episodeId}_seg_2`,
					kind: "dialogue",
					speaker: "hostB",
					stopId,
					lang: "en",
					text: "On a real walk we pair your due premise-to-conclusion chains with unverified library passages. Whenever multiple premises jointly entail a conclusion, dropping one hidden scope condition breaks the inference.",
				},
				{
					id: `${episodeId}_chk_1`,
					kind: "checkpoint",
					controlNumber: 1,
					speaker: "hostB",
					stopId,
					lang: "en",
					question: "Warm-up control: when an unverified source states a bold conclusion without listing its boundary conditions, what should you check before accepting it?",
					targetNodeIds: [],
					expectedKeyPoints: ["premise", "boundary", "condition", "mechanism", "verify"],
					scaffoldHint: "Think about what hidden assumptions or scope conditions must hold together for that claim to stay true.",
					modelExplanation: "Check the underlying mechanism, hidden premises, and boundary conditions where the claim holds or fails before treating an unverified source as established knowledge.",
				},
				{
					id: `${episodeId}_outro`,
					kind: "dialogue",
					speaker: "hostA",
					stopId,
					lang: "en",
					text: "Warm-up complete. Finish a teaching session or add library materials anytime, and your next walk will light up real propositions on the map.",
				},
			];

		return {
			id: episodeId,
			title: zh ? "漫步伴学 · 路线热身" : "Audio Walk · Route Warm-Up",
			locale,
			speechLang: zh ? "zh" : "en",
			createdAt: nowIso,
			generatedBy: "deterministic",
			dueChainCount: 0,
			unverifiedSourceCount: 0,
			hosts: WALK_HOSTS,
			segments: normalizeWalkSegments(starterSegments, locale),
		};
	}

	const rawSegments: WalkSegment[] = [];
	let dueChainCount = 0;
	let unverifiedSourceCount = 0;

	input.candidates.forEach((stop, index) => {
		const stepNum = index + 1;
		if (stop.kind === "chain" && stop.conclusion) {
			if (stop.reason === "due" || stop.reason === "weak" || stop.reason === "new") dueChainCount++;
			const c = stop.conclusion;
			const segLang = containsCjk(c.statement) ? "zh" : (zh ? "zh" : "en");
			const useZh = zh || segLang === "zh";

			if (stop.premises.length >= 2) {
				const p1 = stop.premises[0]!;
				const p2 = stop.premises[1]!;
				rawSegments.push({
					id: `${episodeId}_${stepNum}_d1`,
					kind: "dialogue",
					speaker: "hostA",
					stopId: stop.id,
					lang: useZh ? "zh" : "en",
					text: useZh
						? `第 ${stepNum} 站我们来看「${c.name}」。核心结论是：${c.statement}`
						: `Control ${stepNum} brings us to "${c.name}". The core proposition is: ${c.statement}`,
				});
				rawSegments.push({
					id: `${episodeId}_${stepNum}_d2`,
					kind: "dialogue",
					speaker: "hostB",
					stopId: stop.id,
					lang: useZh ? "zh" : "en",
					text: useZh
						? `等等，这个结论并不是孤立成立的。图谱里它同时依赖两个前提——第一，「${p1.name}」：${p1.statement}`
						: `Hold on—that conclusion does not stand alone. In your graph it rests on joint premises. First, "${p1.name}": ${p1.statement}`,
				});
				rawSegments.push({
					id: `${episodeId}_${stepNum}_d3`,
					kind: "dialogue",
					speaker: "hostA",
					stopId: stop.id,
					lang: useZh ? "zh" : "en",
					text: useZh
						? `没错，第二个共同前提是「${p2.name}」：${p2.statement} 只有把这两环扣在一起，推导才真正闭环。`
						: `Exactly, and the co-premise is "${p2.name}": ${p2.statement} Both links have to work together to close the chain.`,
				});
				rawSegments.push({
					id: `${episodeId}_${stepNum}_chk`,
					kind: "checkpoint",
					controlNumber: stepNum,
					speaker: "hostB",
					stopId: stop.id,
					lang: useZh ? "zh" : "en",
					question: useZh
						? `轮到你了：为什么单靠「${p1.name}」还不够，必须结合「${p2.name}」才能推出「${c.name}」？请用你自己的话串起这条因果链。`
						: `Your turn at Control ${stepNum}: why is "${p1.name}" alone insufficient, and how does combining it with "${p2.name}" entail "${c.name}"?`,
					targetNodeIds: stop.targetNodeIds,
					...(stop.chainId ? { chainId: stop.chainId } : {}),
					expectedKeyPoints: extractKeyPhrases([p1.name, p2.name, c.name, c.statement]),
					scaffoldHint: useZh
						? `先想「${p1.name}」提供了什么条件，再看如果没有「${p2.name}」会发生什么偏差，最后落到「${c.name}」。`
						: `Start with what "${p1.name}" establishes, then ask what breaks if "${p2.name}" is missing, and connect both to "${c.name}".`,
					modelExplanation: useZh
						? `因为「${p1.statement}」与「${p2.statement}」互为必要拼图，二者共同作用才严密推出「${c.statement}」。`
						: `"${p1.statement}" and "${p2.statement}" supply complementary conditions that jointly entail "${c.statement}".`,
				});
			} else if (stop.premises.length === 1) {
				const p1 = stop.premises[0]!;
				rawSegments.push({
					id: `${episodeId}_${stepNum}_d1`,
					kind: "dialogue",
					speaker: "hostA",
					stopId: stop.id,
					lang: useZh ? "zh" : "en",
					text: useZh
						? `第 ${stepNum} 站聚焦「${c.name}」。我们先回顾它的基础前提「${p1.name}」：${p1.statement}`
						: `At Control ${stepNum} we focus on "${c.name}", starting from its premise "${p1.name}": ${p1.statement}`,
				});
				rawSegments.push({
					id: `${episodeId}_${stepNum}_d2`,
					kind: "dialogue",
					speaker: "hostB",
					stopId: stop.id,
					lang: useZh ? "zh" : "en",
					text: useZh
						? `从这个前提出发，图谱进一步推导出结论：${c.statement} 很多人容易背下结论，却跳过了中间那一步机制。`
						: `From that premise, the chain derives: ${c.statement} It is easy to recall the headline while glossing over the step connecting them.`,
				});
				rawSegments.push({
					id: `${episodeId}_${stepNum}_chk`,
					kind: "checkpoint",
					controlNumber: stepNum,
					speaker: "hostB",
					stopId: stop.id,
					lang: useZh ? "zh" : "en",
					question: useZh
						? `请试着用两三句话解释：为什么从「${p1.name}」能够顺理成章地推出「${c.name}」？如果前提条件减弱会怎样？`
						: `Explain in your own words: how does "${p1.name}" lead to "${c.name}", and what changes if that premise weakens?`,
					targetNodeIds: stop.targetNodeIds,
					...(stop.chainId ? { chainId: stop.chainId } : {}),
					expectedKeyPoints: extractKeyPhrases([p1.name, p1.statement, c.name, c.statement]),
					scaffoldHint: useZh
						? `抓住「${p1.name}」里的核心机制（${cleanSnippet(p1.statement, 80)}），说明它如何直接决定「${c.name}」。`
						: `Anchor on "${p1.name}" (${cleanSnippet(p1.statement, 90)}) and trace how it directly governs "${c.name}".`,
					modelExplanation: useZh
						? `由前提「${p1.statement}」出发，其内在作用直接导致了「${c.statement}」；一旦前提不满足，该结论便不再稳固成立。`
						: `Because "${p1.statement}", the mechanism directly produces "${c.statement}"; weakening that premise removes the guarantee.`,
				});
			} else {
				rawSegments.push({
					id: `${episodeId}_${stepNum}_d1`,
					kind: "dialogue",
					speaker: "hostA",
					stopId: stop.id,
					lang: useZh ? "zh" : "en",
					text: useZh
						? `第 ${stepNum} 站，来看「${c.name}」：${c.statement}`
						: `At stop ${stepNum}, we look at "${c.name}": ${c.statement}`,
				});
				rawSegments.push({
					id: `${episodeId}_${stepNum}_d2`,
					kind: "dialogue",
					speaker: "hostB",
					stopId: stop.id,
					lang: useZh ? "zh" : "en",
					text: useZh
						? `真正稳固的记忆不只是复述字面，而是能说清它在什么条件下成立、反例长什么样。`
						: `Durable understanding means knowing not just the wording, but why it holds and what a boundary case looks like.`,
				});
				rawSegments.push({
					id: `${episodeId}_${stepNum}_chk`,
					kind: "checkpoint",
					controlNumber: stepNum,
					speaker: "hostB",
					stopId: stop.id,
					lang: useZh ? "zh" : "en",
					question: useZh
						? `请你用自己的话阐述「${c.name}」背后的原理，并举出一个它适用的关键条件或场景。`
						: `In your own words, explain why "${c.name}" holds true and name one concrete condition or scenario where it applies.`,
					targetNodeIds: stop.targetNodeIds,
					expectedKeyPoints: extractKeyPhrases([c.name, c.statement]),
					scaffoldHint: useZh
						? `围绕核心陈述“${cleanSnippet(c.statement, 90)}”，拆解其中的因果关系或限定词。`
						: `Focus on the core claim—"${cleanSnippet(c.statement, 100)}"—and unpack its key causal condition.`,
					modelExplanation: c.statement,
				});
			}
		} else if (stop.kind === "library" && stop.source) {
			unverifiedSourceCount++;
			const src = stop.source;
			const useZh = zh || containsCjk(src.snippet);
			rawSegments.push({
				id: `${episodeId}_${stepNum}_d1`,
				kind: "dialogue",
				speaker: "hostA",
				stopId: stop.id,
				lang: useZh ? "zh" : "en",
				unverifiedSource: true,
				text: useZh
					? `第 ${stepNum} 站我们翻开资料库中尚未核验的材料《${src.title}》（外部资料·待核验）。其中提到：${src.snippet}`
					: `At Control ${stepNum} we open an unverified library passage from "${src.title}" ([unverified source]): ${src.snippet}`,
			});
			rawSegments.push({
				id: `${episodeId}_${stepNum}_d2`,
				kind: "dialogue",
				speaker: "hostB",
				stopId: stop.id,
				lang: useZh ? "zh" : "en",
				unverifiedSource: true,
				text: useZh
					? `注意这份材料带有“外部资料·待核验”标记。我们不能直接盲信原文，而要结合已有原理核对它的隐含前提是否站得住脚。`
					: `Remember this passage is marked [unverified source]. Before folding it into our map, we should scrutinize its hidden assumptions against first principles.`,
			});
			rawSegments.push({
				id: `${episodeId}_${stepNum}_chk`,
				kind: "checkpoint",
				controlNumber: stepNum,
				speaker: "hostB",
				stopId: stop.id,
				lang: useZh ? "zh" : "en",
				question: useZh
					? `审慎核验点：针对《${src.title}》的这段论述，你认为它成立所需的隐含前提或适用边界是什么？`
					: `Critical check on "${src.title}": what hidden assumption or boundary condition must hold for this passage's claim to be valid?`,
				targetNodeIds: [],
				sourceRef: src,
				expectedKeyPoints: extractKeyPhrases([src.title, src.snippet]),
				scaffoldHint: useZh
					? `回想刚才读到的关键信息（${cleanSnippet(src.snippet, 80)}），思考它在什么实验条件、对象范围或机制下才成立。`
					: `Revisit the passage's key claim (${cleanSnippet(src.snippet, 90)}) and identify the scope or mechanism it assumes.`,
				modelExplanation: useZh
					? `核验《${src.title}》时应抓住原文核心论断（${cleanSnippet(src.snippet, 100)}），明确其适用条件并与已验证的学科机制对照。`
					: `Evaluating "${src.title}" requires checking the scope conditions behind (${cleanSnippet(src.snippet, 110)}) against verified domain principles.`,
			});
		}
	});

	rawSegments.push({
		id: `${episodeId}_outro`,
		kind: "dialogue",
		speaker: "hostA",
		stopId: "stop_outro",
		lang: speechLang,
		text: zh
			? `今天的漫步路线全部走完了！你在检查点独立理顺的命题，已经同步记录为练习证据并在知识图谱中点亮。`
			: `That completes today's Audio Walk route! Every proposition you reasoned through at the checkpoints has been logged as practice evidence on your knowledge graph.`,
	});

	const leadTitle = input.candidates[0]?.conclusion?.name ?? input.candidates[0]?.source?.title ?? (zh ? "今日路线" : "Today's Route");
	return {
		id: episodeId,
		title: zh ? `漫步电台 · ${leadTitle}` : `Audio Walk · ${leadTitle}`,
		locale,
		speechLang,
		createdAt: nowIso,
		generatedBy: "deterministic",
		dueChainCount,
		unverifiedSourceCount,
		hosts: WALK_HOSTS,
		segments: normalizeWalkSegments(rawSegments, locale),
	};
}

export type WalkVerdict = "solid" | "scaffold" | "advance_with_reveal";

export interface WalkCheckpointEvaluation {
	verdict: WalkVerdict;
	shouldAdvance: boolean;
	hostSpeaker: WalkHostId;
	hostReply: string;
	matchedKeyPoints: string[];
	missingKeyPoints: string[];
	outcome: "solved" | "solvedWithHints" | "movedOn" | null;
	rung: "R1" | "R3" | null;
	missClass: ReviewMissClass | null;
	grade: ReviewGrade | null;
}

const STUCK_PATTERNS = /^(?:不知道|不清楚|忘了|不会|不确定|提示|跳过|不记得|i\s*don'?t\s*know|not\s*sure|no\s*idea|hint|skip|pass|idk)[.!?。！？\s]*$/i;

/**
 * Deterministic checkpoint evaluator: checks conceptual token overlap and
 * reasoning substance, scaffolding on attempt 1 when stuck and advancing when
 * solid (or revealing on attempt >= 2 so a walker never gets trapped).
 */
export function evaluateCheckpointDeterministically(input: {
	checkpoint: WalkCheckpointSegment;
	replyText: string;
	attempt: number;
	locale: WalkLocale;
	forceReveal?: boolean;
}): WalkCheckpointEvaluation {
	const zh = input.locale === "zh-CN" || input.checkpoint.lang === "zh";
	const reply = input.replyText.trim();

	if (input.forceReveal) {
		return {
			verdict: "advance_with_reveal",
			shouldAdvance: true,
			hostSpeaker: "hostA",
			hostReply: zh
				? `没关系，我们直接把这一环补齐：${input.checkpoint.modelExplanation} 继续往前走吧。`
				: `No problem—let us fill in that link together: ${input.checkpoint.modelExplanation} Let us keep walking.`,
			matchedKeyPoints: [],
			missingKeyPoints: [...input.checkpoint.expectedKeyPoints],
			outcome: "movedOn",
			rung: "R3",
			missClass: "structural",
			grade: 1,
		};
	}

	const replyTokens = new Set(tokenize(reply));
	const matchedKeyPoints: string[] = [];
	const missingKeyPoints: string[] = [];

	for (const point of input.checkpoint.expectedKeyPoints) {
		const pointTokens = tokenize(point);
		if (pointTokens.length === 0) continue;
		const hits = pointTokens.filter((tok) => replyTokens.has(tok)).length;
		const ratio = hits / Math.min(pointTokens.length, 4);
		if (hits >= 2 || ratio >= 0.4) {
			matchedKeyPoints.push(point);
		} else {
			missingKeyPoints.push(point);
		}
	}

	const modelTokens = tokenize(input.checkpoint.modelExplanation);
	const modelOverlap = modelTokens.length === 0
		? 0
		: modelTokens.filter((tok) => replyTokens.has(tok)).length / Math.min(modelTokens.length, 8);

	const explicitStuck = !reply || STUCK_PATTERNS.test(reply);
	const substantiveLength = containsCjk(reply) ? reply.length >= 6 : reply.split(/\s+/).length >= 4;
	const hasReasoningSignal = matchedKeyPoints.length > 0 || modelOverlap >= 0.25 || (input.checkpoint.expectedKeyPoints.length === 0 && substantiveLength);

	if (!explicitStuck && substantiveLength && hasReasoningSignal) {
		const usedScaffold = input.attempt >= 2;
		return {
			verdict: "solid",
			shouldAdvance: true,
			hostSpeaker: "hostA",
			hostReply: zh
				? (usedScaffold
					? `抓到关键了！顺着刚才的提示，你把推理链完整扣上了。我们继续下一段路线。`
					: `说得很到位！你把前提和结论之间的因果机制清晰串起来了，这一站顺利点亮。`)
				: (usedScaffold
					? `You nailed the link! With that cue in place, the reasoning chain holds together cleanly. Onward to the next leg.`
					: `Spot on! You connected the underlying mechanism to the conclusion clearly. Control point logged.`),
			matchedKeyPoints,
			missingKeyPoints,
			outcome: usedScaffold ? "solvedWithHints" : "solved",
			rung: usedScaffold ? "R1" : null,
			missClass: usedScaffold ? "cue" : null,
			grade: usedScaffold ? 2 : 3,
		};
	}

	if (input.attempt <= 1) {
		return {
			verdict: "scaffold",
			shouldAdvance: false,
			hostSpeaker: "hostB",
			hostReply: zh
				? `还差关键一步，给你搭个脚手架：${input.checkpoint.scaffoldHint} 再试着用一两句话连起来？`
				: `Let us build a quick scaffold for the missing step: ${input.checkpoint.scaffoldHint} Give it one more shot in your own words!`,
			matchedKeyPoints,
			missingKeyPoints,
			outcome: null,
			rung: null,
			missClass: null,
			grade: null,
		};
	}

	return {
		verdict: "advance_with_reveal",
		shouldAdvance: true,
		hostSpeaker: "hostA",
		hostReply: zh
			? `这一站我们先帮你把核心逻辑梳通：${input.checkpoint.modelExplanation} 系统已如实记为待巩固复习，我们继续下一段。`
			: `Let us lay out the core mechanism clearly here: ${input.checkpoint.modelExplanation} We will schedule another pass on this node soon—let us keep moving.`,
		matchedKeyPoints,
		missingKeyPoints,
		outcome: "movedOn",
		rung: "R3",
		missClass: "structural",
		grade: 1,
	};
}
