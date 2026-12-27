import "./keys.ts";
import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { piEngineForSpec, type PiEngine } from "../agent/models.ts";
import { promptModelJson } from "./model-json.ts";
import {
	buildDeterministicWalkEpisode,
	graphRouteWalkCandidates,
	evaluateCheckpointDeterministically,
	normalizeWalkSegments,
	planWalkCandidates,
	WALK_HOSTS,
	type WalkCheckpointEvaluation,
	type WalkCheckpointSegment,
	type WalkEpisode,
	type WalkLocale,
	type WalkOverview,
	type WalkSegment,
	type WalkStopCandidate,
} from "../core/audio-walk.ts";
import { CONCLUDE_ACK_TEXT } from "../core/contracts/chat.ts";
import type { GraphNode } from "../core/contracts/graph.ts";
import { emit } from "../core/events.ts";
import { getGraph } from "../core/graph.ts";
import { nodeNeedsTranslation } from "../core/graph-translations.ts";
import {
	newGraphContextMessage,
	newMessageId,
	newSceneLineMessage,
	PRACTICE_CONCLUDE_TOOL,
	PRACTICE_PROBLEM_TOOL,
	type LhMessage,
} from "../core/native-messages.ts";
import type { ChatStore, GraphStore, SettingsStore } from "../core/ports.ts";
import type { RecallDocument } from "../core/recall.ts";
import { reviewSnapshot, REVIEW_DEFAULTS, type ReviewSnapshot } from "../core/review.ts";
import type { ResolvedGraphLanguage } from "../core/settings.ts";
import { resolveGraphLanguage, resolveSlot } from "../core/settings-resolution.ts";
import {
	cleanSpacedPdfText,
	formatSourceDisplayTitle,
	isSpacedLatinCoverNoise,
	isTruncatedEnglishSentenceHeading,
} from "../core/source-study.ts";
import { recallStore } from "../store/recall.ts";
import { localizeNodesForLanguage, scheduleGraphTranslation } from "./graph-translations.ts";
import { readLibraryDisplayNames, readLibrarySources } from "./library.ts";
import { reviewView } from "./review.ts";
import { sourceDisplayName } from "./source-name.ts";
import { stores } from "./stores.ts";

export interface WalkCheckpointRespondRequest {
	action: "respond";
	episodeTitle?: string;
	locale?: WalkLocale;
	chatId?: string | null;
	checkpoint: WalkCheckpointSegment;
	replyText: string;
	via: "speech" | "typed";
	attempt?: number;
	forceReveal?: boolean;
	fast?: boolean;
}

export interface WalkPlanRequest {
	action?: "plan";
	locale?: WalkLocale;
	maxStops?: number;
	fast?: boolean;
	routeIds?: string[];
}

export type WalkApiPostRequest = WalkPlanRequest | WalkCheckpointRespondRequest;

export interface WalkCheckpointRespondResult {
	evaluation: WalkCheckpointEvaluation;
	chatId: string | null;
	loggedNodeIds: string[];
	grade: number | null;
	outcome: WalkCheckpointEvaluation["outcome"];
}

export interface AudioWalkServiceDeps {
	chatStore: Pick<ChatStore, "createChat" | "getChat" | "listChats" | "saveMessages">;
	graphStore: Pick<GraphStore, "readNodes" | "readChains" | "readSources">;
	settingsStore: Pick<SettingsStore, "readSettings">;
	getReviewSnapshot?: (nowMs?: number) => ReviewSnapshot;
	readLibraryDocs?: () => RecallDocument[] | Promise<RecallDocument[]>;
	localizeNodes?: (nodes: readonly GraphNode[], targetLang: ResolvedGraphLanguage) => GraphNode[];
	triggerTranslation?: (targetLang: ResolvedGraphLanguage) => boolean;
	generateEpisodeWithModel?: (input: {
		candidates: readonly WalkStopCandidate[];
		locale: WalkLocale;
		fallback: WalkEpisode;
	}) => Promise<WalkEpisode | null>;
	evaluateReplyWithModel?: (input: {
		checkpoint: WalkCheckpointSegment;
		replyText: string;
		attempt: number;
		locale: WalkLocale;
	}) => Promise<WalkCheckpointEvaluation | null>;
	now?: () => number;
}

const modelDialogueTurnSchema = Type.Object({
	speaker: Type.Union([Type.Literal("hostA"), Type.Literal("hostB")]),
	text: Type.String({ minLength: 1 }),
});

const modelStopScriptSchema = Type.Object({
	stopId: Type.String({ minLength: 1 }),
	dialogue: Type.Array(modelDialogueTurnSchema, { minItems: 2, maxItems: 3 }),
	question: Type.String({ minLength: 1 }),
	scaffoldHint: Type.String({ minLength: 1 }),
});

const modelEpisodePayloadSchema = Type.Object({
	title: Type.Optional(Type.String({ minLength: 1 })),
	stops: Type.Array(modelStopScriptSchema, { minItems: 1 }),
	outro: Type.Optional(Type.String({ minLength: 1 })),
});

const modelEvalPayloadSchema = Type.Object({
	verdict: Type.Union([
		Type.Literal("solid"),
		Type.Literal("scaffold"),
		Type.Literal("advance_with_reveal"),
	]),
	hostSpeaker: Type.Union([Type.Literal("hostA"), Type.Literal("hostB")]),
	hostReply: Type.String({ minLength: 1 }),
});

const FILENAME_LIKE_TITLE_RE = /(?:^[A-Za-z]:[\\/]|__|10\.\d{4,9}[/_-]|\.(?:pdf|html?|md|txt|docx?|epub)$)/i;

/** Clean PDF-extracted spaced CJK characters ("《论 自 我 之 审 问》" -> "《论自我之审问》")
 * and strip spaced-out Latin cover/epigraph noise ("S I N G U L O S D I E S ...") for walk scripts. */
export function cleanWalkText(text: string, locale: WalkLocale = "zh-CN"): string {
	return cleanSpacedPdfText(text, { locale });
}

export function sanitizeWalkLibraryDoc(
	doc: RecallDocument,
	locale: WalkLocale = "zh-CN",
	libraryNames?: Map<string, string>,
): RecallDocument | null {
	const cleanedText = cleanWalkText(doc.text, locale);
	if (!cleanedText) return null;

	const filePath = doc.location && "filePath" in doc.location ? doc.location.filePath : undefined;
	const rawCleanedTitle = cleanWalkText(doc.title, locale);
	const titleIsBad =
		!rawCleanedTitle
		|| isSpacedLatinCoverNoise(doc.title)
		|| (locale === "zh-CN" && isTruncatedEnglishSentenceHeading(rawCleanedTitle));

	let nextTitle = rawCleanedTitle;
	if (titleIsBad) {
		nextTitle = filePath
			? sourceDisplayName(filePath, libraryNames ?? readLibraryDisplayNames(), locale)
			: formatSourceDisplayTitle(rawCleanedTitle, { locale });
	} else if (FILENAME_LIKE_TITLE_RE.test(rawCleanedTitle)) {
		nextTitle = filePath
			? sourceDisplayName(filePath, libraryNames ?? readLibraryDisplayNames(), locale)
			: formatSourceDisplayTitle(rawCleanedTitle, { locale });
	}

	return {
		...doc,
		title: nextTitle || (filePath ? sourceDisplayName(filePath, libraryNames ?? readLibraryDisplayNames(), locale) : doc.title),
		text: cleanedText,
	};
}

function sanitizeWalkEpisode(episode: WalkEpisode, locale: WalkLocale): WalkEpisode {
	return {
		...episode,
		title: cleanWalkText(episode.title, locale) || episode.title,
		segments: episode.segments.map((seg) => {
			if (seg.kind === "dialogue") {
				return {
					...seg,
					text: cleanWalkText(seg.text, locale) || seg.text,
				};
			}
			return {
				...seg,
				question: cleanWalkText(seg.question, locale) || seg.question,
				scaffoldHint: cleanWalkText(seg.scaffoldHint, locale) || seg.scaffoldHint,
				modelExplanation: cleanWalkText(seg.modelExplanation, locale) || seg.modelExplanation,
				expectedKeyPoints: seg.expectedKeyPoints
					.map((kp) => cleanWalkText(kp, locale))
					.filter((kp) => kp.length > 0),
				...(seg.sourceRef
					? {
						sourceRef: {
							...seg.sourceRef,
							title: cleanWalkText(seg.sourceRef.title, locale) || seg.sourceRef.title,
							snippet: cleanWalkText(seg.sourceRef.snippet, locale) || seg.sourceRef.snippet,
						},
					}
					: {}),
			};
		}),
	};
}

async function defaultReadLibraryDocs(
	graphStore: Pick<GraphStore, "readSources">,
	locale: WalkLocale = "zh-CN",
): Promise<RecallDocument[]> {
	const docs: RecallDocument[] = [];
	const seenFiles = new Set<string>();
	const libraryNames = readLibraryDisplayNames();

	try {
		const cached = await recallStore.readIndexAsync();
		if (cached) {
			for (const doc of cached.documents) {
				if (doc.kind !== "source") continue;
				const cleaned = sanitizeWalkLibraryDoc(doc, locale, libraryNames);
				if (!cleaned) continue;
				docs.push(cleaned);
				if (cleaned.location && "filePath" in cleaned.location) {
					seenFiles.add(cleaned.location.filePath);
				}
			}
		}
	} catch {
		// Ignore corrupt/missing recall cache and fall back to direct source metadata.
	}

	try {
		for (const libSource of readLibrarySources()) {
			if (seenFiles.has(libSource.filePath)) continue;
			const ext = path.extname(libSource.filePath).toLowerCase();
			if (ext === ".md" || ext === ".txt") {
				try {
					const raw = fs.readFileSync(libSource.filePath, "utf8").trim();
					if (raw) {
						seenFiles.add(libSource.filePath);
						const cleaned = sanitizeWalkLibraryDoc({
							kind: "source",
							id: libSource.id,
							title: sourceDisplayName(libSource.filePath, libraryNames, locale),
							text: raw.slice(0, 600),
							location: { filePath: libSource.filePath },
						}, locale, libraryNames);
						if (cleaned) docs.push(cleaned);
					}
				} catch {
					// Unreadable file skipped gracefully.
				}
			}
		}
	} catch {
		// Library root unconfigured or inaccessible.
	}

	for (const note of graphStore.readSources()) {
		if (seenFiles.has(note.filePath)) continue;
		const ext = path.extname(note.filePath).toLowerCase();
		if (ext === ".md" || ext === ".txt") {
			try {
				const raw = fs.readFileSync(note.filePath, "utf8").trim();
				if (raw) {
					seenFiles.add(note.filePath);
					const cleaned = sanitizeWalkLibraryDoc({
						kind: "source",
						id: note.id,
						title: sourceDisplayName(note.filePath, libraryNames, locale),
						text: raw.slice(0, 600),
						location: { filePath: note.filePath },
					}, locale, libraryNames);
					if (cleaned) docs.push(cleaned);
				}
			} catch {
				// Source file moved since import; skip gracefully.
			}
		}
	}

	return docs;
}

function practicedSourceSet(
	graphStore: Pick<GraphStore, "readNodes" | "readSources">,
	review: ReviewSnapshot,
): Set<string> {
	const practicedNodeIds = new Set(review.events.map((e) => e.nodeId));
	const sourceById = new Map(graphStore.readSources().map((s) => [s.id, s.filePath]));
	const paths = new Set<string>();
	for (const node of graphStore.readNodes()) {
		if (!practicedNodeIds.has(node.id)) continue;
		for (const p of node.provenance) {
			const fp = sourceById.get(p.chatId);
			if (fp) paths.add(fp);
		}
	}
	return paths;
}

function syntheticStamps() {
	return {
		api: "faux",
		provider: "synthetic",
		model: "audio-walk",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
	} as const;
}

export function createAudioWalkService(deps: AudioWalkServiceDeps) {
	const nowFn = deps.now ?? (() => Date.now());

	const resolveTargetLang = (requestLocale?: string | null): ResolvedGraphLanguage => {
		const settings = deps.settingsStore.readSettings();
		return resolveGraphLanguage(
			settings?.graph?.propositionLanguage,
			settings?.appearance?.language,
			requestLocale,
		);
	};

	const loadLocalizedGraph = (requestLocale?: string | null) => {
		const graph = getGraph(deps.graphStore as GraphStore);
		const targetLang = resolveTargetLang(requestLocale);
		const localize = deps.localizeNodes ?? localizeNodesForLanguage;
		const nodes = targetLang === "source" ? graph.nodes : localize(graph.nodes, targetLang);
		if (targetLang !== "source" && nodes.some((node) => nodeNeedsTranslation(node, targetLang))) {
			const trigger = deps.triggerTranslation ?? scheduleGraphTranslation;
			trigger(targetLang);
		}
		return { ...graph, nodes, targetLang };
	};

	const computeReview = (nowMs: number, localizedNodes?: readonly GraphNode[]): ReviewSnapshot => {
		if (deps.getReviewSnapshot) return deps.getReviewSnapshot(nowMs);
		const nodes = localizedNodes ? [...localizedNodes] : getGraph(deps.graphStore as GraphStore).nodes;
		const summaries = deps.chatStore.listChats();
		const teachStarts = new Map(
			summaries
				.filter((s) => s.kind !== "practice")
				.map((s) => [s.id, Date.parse(s.createdAt)] as const)
				.filter(([, t]) => Number.isFinite(t)),
		);
		const chats = summaries.flatMap((s) => {
			const rec = deps.chatStore.getChat(s.id);
			return rec ? [rec] : [];
		});
		return reviewSnapshot(nodes, chats, nowMs, REVIEW_DEFAULTS, teachStarts);
	};

	const selectCheapOrStrongEngine = (): PiEngine | null => {
		const settings = deps.settingsStore.readSettings();
		const spec = resolveSlot(settings?.models?.cheap) ?? resolveSlot(settings?.models?.strong);
		if (!spec) return null;
		return piEngineForSpec(
			spec,
			false,
			undefined,
			() => deps.settingsStore.readSettings()?.models?.cheap?.cacheRetention,
		);
	};

	const defaultGenerateWithModel: NonNullable<AudioWalkServiceDeps["generateEpisodeWithModel"]> = async ({
		candidates,
		locale,
		fallback,
	}) => {
		const engine = selectCheapOrStrongEngine();
		if (!engine) throw Object.assign(new Error("Set a cheap or strong model in Settings for Audio Walk"), { status: 503 });

		const zh = locale === "zh-CN";
		const systemPrompt = [
			"You write brisk, natural two-host audio-walk study dialogues for a walking learner.",
			zh
				? "Speak natural Simplified Chinese. Host A (hostA) is 主讲领航员 (clear route framing); Host B (hostB) is 追问搭档 (curious mechanism prober). Write EVERY field (title, dialogue turns, question, scaffoldHint, outro) in natural Simplified Chinese even if an input proposition or source excerpt contains English; translate English claims cleanly while keeping standard chemical formulas, abbreviations, and mathematical symbols accurate."
				: "Speak natural concise English. Host A (hostA) is Route Navigator; Host B (hostB) is Probing Co-Host.",
			"For EVERY stop in the input, produce 2 or 3 short conversational dialogue turns (1-2 sentences each, easy to listen to eyes-free), followed by one concrete reasoning `question` and one Socratic `scaffoldHint`.",
			"Whenever a stop has `unverified: true` (library source), explicitly treat it as an unverified external source (`外部资料·待核验` / `[unverified source]`) whose hidden premises must be checked.",
			'Return ONLY valid JSON matching: {"title":"...","stops":[{"stopId":"...","dialogue":[{"speaker":"hostA"|"hostB","text":"..."}],"question":"...","scaffoldHint":"..."}],"outro":"..."}',
		].join("\n\n");

		const raw = await promptModelJson(
			engine,
			{ requireStop: true },
			systemPrompt,
			JSON.stringify({
				locale,
				stops: candidates.map((c) => ({
					stopId: c.id,
					kind: c.kind,
					conclusion: c.conclusion,
					premises: c.premises,
					source: c.source,
				})),
			}),
		);

		if (!Value.Check(modelEpisodePayloadSchema, raw)) {
			throw new Error(`Audio Walk script: ${Value.Errors(modelEpisodePayloadSchema, raw)[0]?.message ?? "Invalid episode"}`);
		}
		const byStopId = new Map(raw.stops.map((stop) => [stop.stopId, stop]));
		const mergedSegments: WalkSegment[] = [];

		candidates.forEach((candidate, index) => {
			const scripted = byStopId.get(candidate.id);
			const checkpoint = fallback.segments.find(
				(segment): segment is WalkCheckpointSegment => segment.stopId === candidate.id && segment.kind === "checkpoint",
			);
			if (!scripted || !checkpoint) throw new Error(`Audio Walk script is missing stop ${candidate.id}`);

			scripted.dialogue.forEach((turn, turnIndex) => {
				mergedSegments.push({
					id: `${fallback.id}_${index + 1}_m${turnIndex + 1}`,
					kind: "dialogue",
					speaker: turn.speaker,
					text: turn.text.trim(),
					stopId: candidate.id,
					lang: checkpoint.lang,
					...(candidate.kind === "library" ? { unverifiedSource: true } : {}),
				});
			});
			mergedSegments.push({ ...checkpoint, question: scripted.question.trim(), scaffoldHint: scripted.scaffoldHint.trim() });
		});

		if (raw.outro?.trim()) {
			mergedSegments.push({
				id: `${fallback.id}_outro`,
				kind: "dialogue",
				speaker: "hostA",
				stopId: "stop_outro",
				lang: fallback.speechLang,
				text: raw.outro.trim(),
			});
		}

		return {
			...fallback,
			title: raw.title?.trim() || fallback.title,
			generatedBy: "model",
			segments: normalizeWalkSegments(mergedSegments, locale),
		};
	};

	const defaultEvaluateWithModel: NonNullable<AudioWalkServiceDeps["evaluateReplyWithModel"]> = async ({
		checkpoint,
		replyText,
		attempt,
		locale,
	}) => {
		const engine = selectCheapOrStrongEngine();
		if (!engine) throw Object.assign(new Error("Set a cheap or strong model in Settings for Audio Walk"), { status: 503 });

		const zh = locale === "zh-CN" || checkpoint.lang === "zh";
		const systemPrompt = [
			"You are evaluating a walking learner's spoken/typed reasoning at an interactive Audio Walk checkpoint.",
			zh ? "Respond in natural Simplified Chinese (1-3 spoken sentences)." : "Respond in natural concise English (1-3 spoken sentences).",
			"Be forgiving of speech-to-text homophones, disfluencies, and informal phrasing; judge conceptual causal reasoning.",
			attempt <= 1
				? 'If the learner captures the core causal link, set verdict="solid". If incomplete or stuck, set verdict="scaffold" and give a brief Socratic hint without giving away the full answer.'
				: 'This is attempt 2+ after a scaffold. If they now connect the core idea, set verdict="solid". Otherwise set verdict="advance_with_reveal" and clearly explain the missing link so they can keep walking.',
			'Return ONLY valid JSON: {"verdict":"solid"|"scaffold"|"advance_with_reveal","hostSpeaker":"hostA"|"hostB","hostReply":"..."}',
		].join("\n\n");

		const raw = await promptModelJson(
			engine,
			{ requireStop: true },
			systemPrompt,
			JSON.stringify({
				question: checkpoint.question,
				expectedKeyPoints: checkpoint.expectedKeyPoints,
				scaffoldHint: checkpoint.scaffoldHint,
				modelExplanation: checkpoint.modelExplanation,
				attempt,
				learnerReply: replyText,
			}),
		);

		if (!Value.Check(modelEvalPayloadSchema, raw)) {
			throw new Error(`Audio Walk evaluation: ${Value.Errors(modelEvalPayloadSchema, raw)[0]?.message ?? "Invalid checkpoint response"}`);
		}
		const deterministic = evaluateCheckpointDeterministically({ checkpoint, replyText, attempt, locale });

		if (raw.verdict === "solid") {
			const usedScaffold = attempt >= 2;
			return {
				verdict: "solid",
				shouldAdvance: true,
				hostSpeaker: raw.hostSpeaker,
				hostReply: raw.hostReply.trim(),
				matchedKeyPoints: deterministic.matchedKeyPoints,
				missingKeyPoints: deterministic.missingKeyPoints,
				outcome: usedScaffold ? "solvedWithHints" : "solved",
				rung: usedScaffold ? "R1" : null,
				missClass: usedScaffold ? "cue" : null,
				grade: usedScaffold ? 2 : 3,
			};
		}
		if (raw.verdict === "scaffold" && attempt <= 1) {
			return {
				verdict: "scaffold",
				shouldAdvance: false,
				hostSpeaker: raw.hostSpeaker,
				hostReply: raw.hostReply.trim(),
				matchedKeyPoints: deterministic.matchedKeyPoints,
				missingKeyPoints: deterministic.missingKeyPoints,
				outcome: null,
				rung: null,
				missClass: null,
				grade: null,
			};
		}
		return {
			verdict: "advance_with_reveal",
			shouldAdvance: true,
			hostSpeaker: raw.hostSpeaker,
			hostReply: raw.hostReply.trim(),
			matchedKeyPoints: deterministic.matchedKeyPoints,
			missingKeyPoints: deterministic.missingKeyPoints,
			outcome: "movedOn",
			rung: "R3",
			missClass: "structural",
			grade: 1,
		};
	};

	async function getOverview(maxStops = 5, requestLocale?: string | null): Promise<WalkOverview> {
		const nowMs = nowFn();
		const graph = loadLocalizedGraph(requestLocale);
		const review = computeReview(nowMs, graph.nodes);
		const preferLocale: WalkLocale | undefined =
			graph.targetLang === "zh-CN" || requestLocale?.toLowerCase().startsWith("zh")
				? "zh-CN"
				: requestLocale === "en"
					? "en"
					: undefined;
		const docLocale: WalkLocale = preferLocale ?? "zh-CN";
		const rawLibraryDocuments = await (deps.readLibraryDocs ?? (() => defaultReadLibraryDocs(deps.graphStore, docLocale)))();
		const libraryNames = readLibraryDisplayNames();
		const libraryDocuments = rawLibraryDocuments
			.map((doc) => sanitizeWalkLibraryDoc(doc, docLocale, libraryNames))
			.filter((doc): doc is RecallDocument => doc !== null);
		const practicedPaths = practicedSourceSet(deps.graphStore, review);
		const { candidates, stats } = planWalkCandidates({
			propositions: graph.nodes,
			chains: graph.chains,
			review,
			libraryDocuments,
			practicedSourcePaths: practicedPaths,
			maxStops,
			...(preferLocale ? { preferLocale } : {}),
		});
		const settings = deps.settingsStore.readSettings();
		const hasConfiguredModel = Boolean(
			resolveSlot(settings?.models?.cheap) ?? resolveSlot(settings?.models?.strong),
		);
		return {
			stats,
			candidates,
			hosts: WALK_HOSTS,
			hasConfiguredModel,
		};
	}

	async function planEpisode(request: WalkPlanRequest = {}): Promise<WalkEpisode> {
		const locale: WalkLocale = request.locale === "en" ? "en" : "zh-CN";
		const maxStops = Math.max(1, Math.trunc(request.maxStops ?? 5));
		const nowMs = nowFn();
		const routeIds = request.routeIds;
		const candidates = routeIds ? (() => {
			const { nodes, chains } = loadLocalizedGraph(locale);
			return graphRouteWalkCandidates(routeIds, nodes, chains);
		})() : (await getOverview(maxStops, locale)).candidates;
		if (routeIds && !candidates.length) throw Object.assign(new Error("No remaining graph route stops"), { status: 404 });
		const fallback = sanitizeWalkEpisode(buildDeterministicWalkEpisode({
			candidates,
			locale,
			episodeId: `walk_${nowMs.toString(36)}`,
			nowIso: new Date(nowMs).toISOString(),
		}), locale);

		if (request.fast || !candidates.length) return fallback;
		const generator = deps.generateEpisodeWithModel ?? defaultGenerateWithModel;
		const episode = await generator({ candidates, locale, fallback });
		if (!episode) throw new Error("Audio Walk model returned no episode");
		return sanitizeWalkEpisode(episode, locale);
	}

	async function respondToCheckpoint(request: WalkCheckpointRespondRequest): Promise<WalkCheckpointRespondResult> {
		const locale: WalkLocale = request.locale === "en" ? "en" : "zh-CN";
		const attempt = Math.max(1, Math.trunc(request.attempt ?? 1));
		const replyText = (request.replyText ?? "").trim();

		let evaluation: WalkCheckpointEvaluation | null;
		if (!request.fast && !request.forceReveal && replyText) {
			const evaluator = deps.evaluateReplyWithModel ?? defaultEvaluateWithModel;
			evaluation = await evaluator({ checkpoint: request.checkpoint, replyText, attempt, locale });
			if (!evaluation) throw new Error("Audio Walk model returned no checkpoint evaluation");
		} else {
			evaluation = evaluateCheckpointDeterministically({
				checkpoint: request.checkpoint,
				replyText,
				attempt,
				locale,
				forceReveal: request.forceReveal,
			});
		}

		// Only log durable practice review evidence once the checkpoint concludes on real graph nodes.
		const graph = loadLocalizedGraph(locale);
		const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
		const validNodeIds = (request.checkpoint.targetNodeIds ?? []).filter((id) => nodeById.has(id));

		if (evaluation.outcome === null || validNodeIds.length === 0) {
			return {
				evaluation,
				chatId: request.chatId ?? null,
				loggedNodeIds: [],
				grade: evaluation.grade,
				outcome: evaluation.outcome,
			};
		}

		const nowMs = nowFn();
		let chatRecord = request.chatId ? deps.chatStore.getChat(request.chatId) : null;
		let createdNewChat = false;
		if (!chatRecord || chatRecord.kind !== "practice") {
			const title = request.episodeTitle?.trim() || (locale === "zh-CN" ? "漫步伴学电台" : "Audio Walk");
			chatRecord = deps.chatStore.createChat(title, "practice");
			createdNewChat = true;
		}

		const messages: LhMessage[] = [...chatRecord.messages];
		if (messages.length === 0) {
			const picks = validNodeIds
				.map((id) => nodeById.get(id))
				.filter((n): n is NonNullable<typeof n> => n !== undefined)
				.map((n) => ({ id: n.id, name: n.name, statement: n.statement }));
			messages.push(newGraphContextMessage(picks, []));
		}

		const problemCallId = `walk_prob_${newMessageId()}`;
		const concludeCallId = `walk_conc_${newMessageId()}`;
		const stamps = syntheticStamps();

		const poseMessage: LhMessage = {
			id: newMessageId(),
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: problemCallId,
					name: PRACTICE_PROBLEM_TOOL,
					arguments: {
						mode: request.via === "speech" ? "spoken" : "short_text",
						target: validNodeIds,
						statement: request.checkpoint.question,
						modelSolution: request.checkpoint.modelExplanation,
						scene: {
							setting: chatRecord.title,
							learnerRole: "Walker",
							cast: [
								{ id: "hostA", name: WALK_HOSTS[0].label[locale], persona: "Route Navigator" },
								{ id: "hostB", name: WALK_HOSTS[1].label[locale], persona: "Probing Co-Host" },
							],
							beats: [
								{
									id: request.checkpoint.id,
									speaker: "hostB",
									goal: request.checkpoint.question,
									target: validNodeIds,
								},
							],
						},
					},
				},
			],
			timestamp: nowMs - 1,
			...stamps,
		};

		const poseAck: LhMessage = {
			id: newMessageId(),
			role: "toolResult",
			toolCallId: problemCallId,
			toolName: PRACTICE_PROBLEM_TOOL,
			content: [{ type: "text", text: "Checkpoint posed." }],
			isError: false,
			timestamp: nowMs - 1,
		};

		const learnerLine = newSceneLineMessage({
			problemCallId,
			role: "learner",
			text: replyText || (locale === "zh-CN" ? "（请求直接解析）" : "(Requested explanation)"),
			via: request.via,
			beat: request.checkpoint.id,
		});

		const concludeMessage: LhMessage = {
			id: newMessageId(),
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: concludeCallId,
					name: PRACTICE_CONCLUDE_TOOL,
					arguments: {
						outcome: evaluation.outcome,
						rung: evaluation.rung,
						missClass: evaluation.missClass,
					},
				},
				{
					type: "text",
					text: evaluation.hostReply,
				},
			],
			timestamp: nowMs,
			...stamps,
		};

		const concludeAck: LhMessage = {
			id: newMessageId(),
			role: "toolResult",
			toolCallId: concludeCallId,
			toolName: PRACTICE_CONCLUDE_TOOL,
			content: [{ type: "text", text: CONCLUDE_ACK_TEXT }],
			details: { outcome: evaluation.outcome, problemCallId },
			isError: false,
			timestamp: nowMs,
		};

		messages.push(poseMessage, poseAck, learnerLine, concludeMessage, concludeAck);
		deps.chatStore.saveMessages(chatRecord.id, messages);
		if (createdNewChat) emit("chats-changed", {});
		emit("record-changed", { chatId: chatRecord.id });
		emit("turn-settled", { chatId: chatRecord.id });

		return {
			evaluation,
			chatId: chatRecord.id,
			loggedNodeIds: validNodeIds,
			grade: evaluation.grade,
			outcome: evaluation.outcome,
		};
	}

	return {
		getOverview,
		planEpisode,
		respondToCheckpoint,
	};
}

export const defaultAudioWalkService = createAudioWalkService({
	chatStore: stores.chatStore,
	graphStore: stores.graphStore,
	settingsStore: stores.settingsStore,
	getReviewSnapshot: reviewView,
});

export async function audioWalkOverviewResponse(
	req: Request,
	service: ReturnType<typeof createAudioWalkService> = defaultAudioWalkService,
): Promise<Response> {
	const url = new URL(req.url);
	const rawMax = Number(url.searchParams.get("maxStops") ?? "5");
	const maxStops = Number.isFinite(rawMax) ? Math.max(1, Math.trunc(rawMax)) : 5;
	const locale = url.searchParams.get("locale") ?? req.headers.get("accept-language");
	return Response.json(await service.getOverview(maxStops, locale), {
		headers: { "Cache-Control": "no-store" },
	});
}

async function audioWalkActionResponse(action: () => Promise<unknown>): Promise<Response> {
	try {
		return Response.json(await action(), { headers: { "Cache-Control": "no-store" } });
	} catch (error) {
		console.error("audio-walk.action", error instanceof Error ? error.constructor.name : typeof error);
		const status = (error as { status?: unknown } | null)?.status;
		return Response.json({ error: error instanceof Error ? error.message : String(error) }, {
			status: typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500,
		});
	}
}

export async function audioWalkPostResponse(
	req: Request,
	service: ReturnType<typeof createAudioWalkService> = defaultAudioWalkService,
): Promise<Response> {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	if (typeof body !== "object" || body === null) {
		return Response.json({ error: "Request body must be an object" }, { status: 400 });
	}

	const payload = body as Record<string, unknown>;
	const action = payload.action ?? "plan";

	if (action === "plan") {
		const routeIds = payload.routeIds;
		if (routeIds !== undefined && (!Array.isArray(routeIds) || !routeIds.every((id) => typeof id === "string"))) {
			return Response.json({ error: "routeIds must be an array of node IDs" }, { status: 400 });
		}
		const locale: WalkLocale = payload.locale === "en" ? "en" : "zh-CN";
		const maxStops = typeof payload.maxStops === "number" && Number.isFinite(payload.maxStops)
			? Math.max(1, Math.trunc(payload.maxStops))
			: 5;
		return audioWalkActionResponse(async () => ({ episode: await service.planEpisode({
			action: "plan",
			locale,
			maxStops,
			fast: payload.fast === true,
			routeIds,
		}) }));
	}

	if (action === "respond") {
		const checkpoint = payload.checkpoint as WalkCheckpointSegment | undefined;
		if (!checkpoint || typeof checkpoint !== "object" || typeof checkpoint.id !== "string" || typeof checkpoint.question !== "string") {
			return Response.json({ error: "Checkpoint payload is required" }, { status: 400 });
		}
		const via = payload.via === "speech" ? "speech" : payload.via === "typed" ? "typed" : null;
		if (!via) {
			return Response.json({ error: "via must be 'speech' or 'typed'" }, { status: 400 });
		}
		const replyText = typeof payload.replyText === "string" ? payload.replyText : "";
		const forceReveal = Boolean(payload.forceReveal);
		if (!forceReveal && !replyText.trim()) {
			return Response.json({ error: "replyText must be non-empty unless forceReveal is true" }, { status: 400 });
		}
		return audioWalkActionResponse(() => service.respondToCheckpoint({
			action: "respond",
			episodeTitle: typeof payload.episodeTitle === "string" ? payload.episodeTitle : undefined,
			locale: payload.locale === "en" ? "en" : "zh-CN",
			chatId: typeof payload.chatId === "string" ? payload.chatId : null,
			checkpoint,
			replyText,
			via,
			attempt: typeof payload.attempt === "number" ? payload.attempt : 1,
			forceReveal,
			fast: payload.fast === true,
		}));
	}

	return Response.json({ error: `Unknown action: ${String(action)}` }, { status: 400 });
}
