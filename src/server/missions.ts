import { isExternalCliProvider } from "../core/contracts/external-cli.ts";
import "./keys.ts";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { LEDGER_FILES } from "../../config.ts";
import { piEngineForSpec } from "../agent/models.ts";
import { normalizeContext } from "@earendil-works/pi-ai";
import { readTextIfExists, StoreFileError, storeFileErrorResponse } from "../store/read-file.ts";
import type { GraphNode } from "../core/contracts/graph.ts";
import { titleFromPrompt } from "../core/contracts/graph.ts";
import {
	analyzeDeliverableGrounding,
	buildInitialDeliverableDraft,
	isMissionDeliverableType,
	pruneMissionFrontier,
	type DeliverableGroundingReport,
	type MissionDeliverableType,
	type MissionEpistemicRecord,
	type MissionFrontierItem,
	type MissionFrontierReadiness,
	type MissionOverviewData,
	type MissionPickerSource,
	type MissionRecord,
	type SynthesizedMissionGapInput,
} from "../core/mission.ts";
import { formatSourceDisplayTitle } from "../core/source-study.ts";
import { deleteMission, getMission as readMission, listMissions, purgeMission, restoreMission, saveMission } from "../store/missions.ts";
import { graphView } from "./graph.ts";
import { effectiveGraphLanguage } from "./graph-translations.ts";
import { readLibraryDisplayNames, readLibrarySources } from "./library.ts";
import { recall } from "./recall.ts";
import { reviewView } from "./review.ts";
import { sourceDisplayName } from "./source-name.ts";
import { effectiveSettings, stores } from "./stores.ts";

export { listMissions, saveMission, deleteMission, restoreMission, purgeMission };

export function getMission(id: string): MissionRecord | null {
	const mission = readMission(id);
	return mission?.trashedAt ? null : mission;
}
export type MissionOverviewPayload = MissionOverviewData & { epistemicError?: string };

export interface CreateMissionInput {
	title?: string;
	objective: string;
	deliverableType?: MissionDeliverableType;
	sourceIds?: string[];
	keywords?: string[];
	draftMarkdown?: string;
	locale?: "en" | "zh-CN";
	synthesizeGaps?: boolean;
}

export interface PatchMissionInput {
	title?: string;
	objective?: string;
	deliverableType?: MissionDeliverableType;
	sourceIds?: string[];
	frontier?: MissionFrontierItem[];
	draftMarkdown?: string;
}

function readEpistemicLedgerLines(): MissionEpistemicRecord[] {
	const file = process.env.LH_DATA_DIR
		? path.join(path.resolve(process.env.LH_DATA_DIR), "graph", "epistemic.jsonl")
		: LEDGER_FILES.epistemic;
	const raw = readTextIfExists(file);
	if (raw === undefined) return [];
	const out: MissionEpistemicRecord[] = [];
	for (const [index, line] of raw.split("\n").entries()) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				throw new Error("Expected a JSON object");
			}
			const record = parsed as MissionEpistemicRecord;
			for (const field of ["nodeId", "id", "status", "verdict", "state", "kind"] as const) {
				if (record[field] != null && typeof record[field] !== "string") {
					throw new Error(`${field} must be a string`);
				}
			}
			out.push(record);
		} catch (error) {
			throw new StoreFileError(file, `Line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return out;
}

export function collectMissionEpistemicStates(
	propositions: readonly GraphNode[],
	nowMs: number = Date.now(),
): Record<string, MissionEpistemicRecord> {
	const entries = readEpistemicLedgerLines();
	const review = reviewView(nowMs);
	const reviewById = new Map(review.scheduled.map((item) => [item.id, item]));
	const states: Record<string, MissionEpistemicRecord> = {};

	for (const node of propositions) {
		const externalOnly =
			node.provenance.length === 0 ||
			node.provenance.every((p) => p.chatId.startsWith("src_"));
		if (externalOnly) {
			states[node.id] = {
				nodeId: node.id,
				status: "unverified_source",
				stable: false,
				verified: false,
				note: "Imported external material [unverified source]",
			};
			continue;
		}
		const rev = reviewById.get(node.id);
		const isDue = rev ? Date.parse(rev.due) <= nowMs : true;
		const weakRetrievability = rev?.retrievability !== undefined && rev.retrievability < 0.75;
		const isStable =
			rev !== undefined &&
			rev.reps > 0 &&
			rev.state === "review" &&
			rev.routing !== "teaching" &&
			!isDue &&
			!weakRetrievability;
		states[node.id] = {
			nodeId: node.id,
			status: isStable ? "verified" : "due_or_weak",
			stable: isStable,
			verified: isStable,
		};
	}

	for (const entry of entries) {
		const key = (entry.nodeId ?? entry.id ?? "").trim();
		if (!key) continue;
		const prev = states[key];
		const rawKind = (entry.status ?? entry.verdict ?? entry.state ?? entry.kind ?? "")
			.trim()
			.toLowerCase();
		const isDisputed =
			entry.disputed === true ||
			entry.contradicted === true ||
			rawKind === "disputed" ||
			rawKind === "contradicted" ||
			rawKind === "conflict" ||
			rawKind === "refuted";
		const isPromoted =
			!isDisputed &&
			(entry.verified === true ||
				rawKind === "verified" ||
				rawKind === "promoted" ||
				rawKind === "resolved");
		states[key] = {
			...prev,
			...entry,
			nodeId: key,
			...(isDisputed
				? { status: "disputed", disputed: true, stable: false, verified: false }
				: isPromoted
					? {
							status: prev?.stable === false && prev.status === "due_or_weak" ? "due_or_weak" : "verified",
							disputed: false,
							verified: true,
							stable: prev ? (prev.status === "unverified_source" ? true : prev.stable !== false) : true,
					  }
					: {}),
		};
	}

	return states;
}

function normalizeSourcePath(filePath: string): string {
	return filePath.replace(/\\/g, "/").trim().toLowerCase();
}

function formatMissionSourceRefLabel(
	sourceRef: NonNullable<MissionFrontierItem["sourceRef"]>,
	libraryNames: Map<string, string>,
	locale: string,
): NonNullable<MissionFrontierItem["sourceRef"]> {
	if (sourceRef.filePath) {
		const base = sourceDisplayName(sourceRef.filePath, libraryNames, locale);
		return {
			...sourceRef,
			label: sourceRef.page !== undefined ? `${base} · p.${sourceRef.page}` : base,
		};
	}
	const pageSuffixMatch = /^(.*?)\s*·\s*p\.(\d+)\s*$/i.exec(sourceRef.label);
	const rawBase = pageSuffixMatch ? pageSuffixMatch[1]! : sourceRef.label;
	const pageText = pageSuffixMatch?.[2] ?? (sourceRef.page !== undefined ? String(sourceRef.page) : undefined);
	const cleanBase = formatSourceDisplayTitle(rawBase, { locale }) || rawBase;
	return {
		...sourceRef,
		label: pageText ? `${cleanBase} · p.${pageText}` : cleanBase,
	};
}

function sanitizeMissionFrontierSourceRefs(
	frontier: readonly MissionFrontierItem[],
	libraryNames: Map<string, string>,
	locale: string,
): MissionFrontierItem[] {
	return frontier.map((item) => (
		item.sourceRef
			? { ...item, sourceRef: formatMissionSourceRefLabel(item.sourceRef, libraryNames, locale) }
			: item
	));
}

function sanitizeMissionRecordDisplay(
	mission: MissionRecord,
	libraryNames: Map<string, string>,
	locale: string,
): MissionRecord {
	return {
		...mission,
		frontier: sanitizeMissionFrontierSourceRefs(mission.frontier, libraryNames, locale),
	};
}

export function collectMissionPickerSources(locale?: string | null): MissionPickerSource[] {
	const seen = new Map<string, MissionPickerSource>();
	const seenPaths = new Set<string>();
	const libraryNames = readLibraryDisplayNames();
	const targetLang = effectiveGraphLanguage(locale);
	for (const src of stores.graphStore.readSources()) {
		const pathKey = normalizeSourcePath(src.filePath);
		if (seenPaths.has(pathKey)) continue;
		seenPaths.add(pathKey);
		seen.set(src.id, {
			id: src.id,
			filePath: src.filePath,
			label: sourceDisplayName(src.filePath, libraryNames, targetLang),
			origin: "graph_notes",
		});
	}
	try {
		for (const libSrc of readLibrarySources()) {
			const pathKey = normalizeSourcePath(libSrc.filePath);
			if (!seen.has(libSrc.id) && !seenPaths.has(pathKey)) {
				seenPaths.add(pathKey);
				seen.set(libSrc.id, {
					id: libSrc.id,
					filePath: libSrc.filePath,
					label: sourceDisplayName(libSrc.filePath, libraryNames, targetLang),
					origin: "library",
				});
			}
		}
	} catch {
		// Library unconfigured or inaccessible — keep graph notes sources
	}
	return [...seen.values()].sort((a, b) => a.label.localeCompare(b.label));
}

async function synthesizeMissionGapsOptional(
	objective: string,
	existingFrontier: readonly MissionFrontierItem[],
): Promise<SynthesizedMissionGapInput[]> {
	const settings = effectiveSettings();
	const slot = settings.models.strong ?? settings.models.cheap;
	if (!slot) return [];

	const engine = piEngineForSpec({ ...slot, thinkingLevel: "minimal" });
	const response = await engine.streamFn(engine.model, normalizeContext({
		systemPrompt: "Identify at most 2 critical prerequisite knowledge gaps required to accomplish the user's engineering or research objective that are NOT already covered by the existing frontier checkpoints. " +
			"Return ONLY a JSON array of objects: [{\"title\":\"short checkpoint label\",\"statement\":\"precise self-contained prerequisite proposition\"}]. Return [] if existing checkpoints already cover the foundation.",
		messages: [{
			role: "user",
			content: JSON.stringify({ objective, existingCheckpoints: existingFrontier.map(({ title, statement }) => ({ title, statement })) }),
			timestamp: Date.now(),
		}],
	}), { signal: AbortSignal.timeout(isExternalCliProvider(slot.provider) ? 30_000 : 6_000), maxTokens: 600 }).result();
	if (response.stopReason !== "stop") throw new Error(response.errorMessage ?? `Prerequisite analysis stopped: ${response.stopReason}`);
	const text = response.content.filter(block => block.type === "text").map(block => block.text).join("").trim();
	const parsed: unknown = JSON.parse(text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
	if (!Array.isArray(parsed)) throw new Error("Prerequisite analysis expected a JSON array");
	return parsed.filter(
		(item): item is SynthesizedMissionGapInput => item && typeof item.title === "string" && typeof item.statement === "string",
	).slice(0, 2);
}

function missionFailure(location: string, error: unknown): string {
	console.error(`missions.${location}`, error instanceof Error ? error.constructor.name : typeof error);
	return error instanceof Error ? error.message : String(error);
}

export function missionErrorResponse(error: unknown): Response {
	const message = missionFailure("route", error);
	return storeFileErrorResponse(error) ?? Response.json({ error: message }, { status: 500 });
}

function loadMissionMastery(propositions: readonly GraphNode[]): Pick<MissionOverviewPayload, "epistemicStates" | "epistemicError"> {
	try { return { epistemicStates: collectMissionEpistemicStates(propositions) }; }
	catch (error) {
		if (!(error instanceof StoreFileError)) throw error;
		return { epistemicStates: {}, epistemicError: missionFailure("loadMastery", error) };
	}
}

async function missionRecall(objective: string, analysisErrors: string[]) {
	try { return await recall(objective, { limit: 12, deep: false }); }
	catch (error) { analysisErrors.push(missionFailure("recall", error)); return []; }
}

async function missionGaps(objective: string, frontier: readonly MissionFrontierItem[], analysisErrors: string[]) {
	try { return await synthesizeMissionGapsOptional(objective, frontier); }
	catch (error) { analysisErrors.push(missionFailure("prerequisites", error)); return []; }
}

export function listMissionsOverview(options?: { trashed?: boolean; locale?: string | null }): MissionOverviewPayload {
	const targetLang = effectiveGraphLanguage(options?.locale);
	const snapshot = graphView(options?.locale);
	const libraryNames = readLibraryDisplayNames();
	return {
		missions: listMissions(options).map((mission) => sanitizeMissionRecordDisplay(mission, libraryNames, targetLang)),
		availableNodes: snapshot.propositions,
		availableSources: collectMissionPickerSources(targetLang),
		...loadMissionMastery(snapshot.propositions),
	};
}

export async function createMissionRecord(input: CreateMissionInput): Promise<{
	mission: MissionRecord;
	prunedOutCount: number;
	matchedGoalNodeIds: string[];
	grounding: DeliverableGroundingReport;
	analysisErrors?: string[];
}> {
	const objective = input.objective.trim();
	const title = (input.title?.trim() || titleFromPrompt(objective)).trim();
	const deliverableType: MissionDeliverableType = isMissionDeliverableType(input.deliverableType)
		? input.deliverableType
		: "technical_memo";
	const sourceIds = [...new Set((input.sourceIds ?? []).filter((s) => typeof s === "string" && s.trim().length > 0))];

	const snapshot = graphView();
	const review = reviewView();
	const epistemicStates = collectMissionEpistemicStates(snapshot.propositions);

	const pickerSources = collectMissionPickerSources();
	const fileSources: Record<string, string> = { ...snapshot.fileSources };
	for (const s of pickerSources) {
		if (!fileSources[s.id]) fileSources[s.id] = s.filePath;
	}

	const analysisErrors: string[] = [];
	const recallHits = await missionRecall(objective, analysisErrors);

	const initialPrune = pruneMissionFrontier({
		objective,
		title,
		keywords: input.keywords,
		deliverableType,
		nodes: snapshot.propositions,
		chains: snapshot.chains,
		reviewItems: review.scheduled,
		recallHits,
		sourceIds,
		fileSources,
		epistemicStates,
	});

	let finalPrune = initialPrune;
	if (objective && input.synthesizeGaps !== false && initialPrune.matchedGoalNodeIds.length < 2) {
		const synthesizedGaps = await missionGaps(objective, initialPrune.frontier, analysisErrors);
		if (synthesizedGaps.length > 0) {
			finalPrune = pruneMissionFrontier({
				objective,
				title,
				keywords: input.keywords,
				deliverableType,
				nodes: snapshot.propositions,
				chains: snapshot.chains,
				reviewItems: review.scheduled,
				recallHits,
				sourceIds,
				fileSources,
				epistemicStates,
				synthesizedGaps,
			});
		}
	}

	const now = new Date().toISOString();
	const targetLang = effectiveGraphLanguage(input.locale);
	const libraryNames = readLibraryDisplayNames();
	const cleanedFrontier = sanitizeMissionFrontierSourceRefs(finalPrune.frontier, libraryNames, targetLang);
	const draftMarkdown =
		typeof input.draftMarkdown === "string"
			? input.draftMarkdown
			: buildInitialDeliverableDraft({
					title,
					objective,
					deliverableType,
					frontier: cleanedFrontier,
					locale: input.locale ?? "zh-CN",
			  });

	const record: MissionRecord = saveMission({
		id: `msn_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`,
		title,
		objective,
		deliverableType,
		createdAt: now,
		updatedAt: now,
		sourceIds,
		frontier: cleanedFrontier,
		draftMarkdown,
		prunedOutCount: finalPrune.prunedOutCount,
	});

	const grounding = analyzeDeliverableGrounding(
		record.draftMarkdown,
		record.frontier,
		snapshot.propositions,
		epistemicStates,
	);

	return {
		mission: record,
		prunedOutCount: finalPrune.prunedOutCount,
		matchedGoalNodeIds: finalPrune.matchedGoalNodeIds,
		grounding,
		...(analysisErrors.length ? { analysisErrors } : {}),
	};
}

export function getMissionDetail(id: string, locale?: string | null): {
	mission: MissionRecord;
	grounding?: DeliverableGroundingReport;
	availableNodes: GraphNode[];
	epistemicStates: Record<string, MissionEpistemicRecord>;
	epistemicError?: string;
} | null {
	const rawMission = getMission(id);
	if (!rawMission) return null;
	const targetLang = effectiveGraphLanguage(locale);
	const mission = sanitizeMissionRecordDisplay(rawMission, readLibraryDisplayNames(), targetLang);
	const snapshot = graphView(locale);
	const mastery = loadMissionMastery(snapshot.propositions);
	const grounding = mastery.epistemicError ? undefined : analyzeDeliverableGrounding(
		mission.draftMarkdown,
		mission.frontier,
		snapshot.propositions,
		mastery.epistemicStates,
	);
	return { mission, grounding, availableNodes: snapshot.propositions, ...mastery };
}

function sanitizeFrontierPatch(raw: unknown, fallback: MissionFrontierItem[]): MissionFrontierItem[] {
	if (!Array.isArray(raw)) return fallback;
	const validReadiness = (v: unknown): v is MissionFrontierReadiness =>
		v === "verified" || v === "unverified_source" || v === "due_or_weak" || v === "missing_gap";
	const items: MissionFrontierItem[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") continue;
		const e = entry as Record<string, unknown>;
		if (
			typeof e.id !== "string" ||
			typeof e.title !== "string" ||
			typeof e.statement !== "string" ||
			typeof e.depth !== "number" ||
			!Array.isArray(e.dependsOn) ||
			!validReadiness(e.readiness)
		) {
			continue;
		}
		items.push({
			id: e.id,
			...(typeof e.nodeId === "string" ? { nodeId: e.nodeId } : {}),
			title: e.title,
			statement: e.statement,
			depth: e.depth,
			dependsOn: e.dependsOn.filter((d): d is string => typeof d === "string"),
			readiness: e.readiness,
			...(e.sourceRef && typeof e.sourceRef === "object" && typeof (e.sourceRef as { label?: unknown }).label === "string"
				? {
						sourceRef: {
							...(typeof (e.sourceRef as { sourceId?: unknown }).sourceId === "string"
								? { sourceId: (e.sourceRef as { sourceId: string }).sourceId }
								: {}),
							...(typeof (e.sourceRef as { filePath?: unknown }).filePath === "string"
								? { filePath: (e.sourceRef as { filePath: string }).filePath }
								: {}),
							...(typeof (e.sourceRef as { page?: unknown }).page === "number"
								? { page: (e.sourceRef as { page: number }).page }
								: {}),
							label: (e.sourceRef as { label: string }).label,
						},
				  }
				: {}),
		});
	}
	return items;
}

export function patchMissionRecord(
	id: string,
	patch: PatchMissionInput,
): { mission: MissionRecord; grounding: DeliverableGroundingReport } | null {
	const existing = getMission(id);
	if (!existing) return null;

	const nextTitle = typeof patch.title === "string" ? patch.title.trim() : existing.title;
	const nextObjective =
		typeof patch.objective === "string" && patch.objective.trim().length > 0
			? patch.objective.trim()
			: existing.objective;
	const nextType = isMissionDeliverableType(patch.deliverableType)
		? patch.deliverableType
		: existing.deliverableType;
	const nextSourceIds = Array.isArray(patch.sourceIds)
		? [...new Set(patch.sourceIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0))]
		: existing.sourceIds;
	const nextFrontier =
		patch.frontier !== undefined
			? sanitizeFrontierPatch(patch.frontier, existing.frontier)
			: existing.frontier;
	const nextDraft =
		typeof patch.draftMarkdown === "string" ? patch.draftMarkdown : existing.draftMarkdown;

	const snapshot = graphView();
	const epistemicStates = collectMissionEpistemicStates(snapshot.propositions);
	const updated = saveMission({
		...existing,
		title: nextTitle,
		objective: nextObjective,
		deliverableType: nextType,
		sourceIds: nextSourceIds,
		frontier: nextFrontier,
		draftMarkdown: nextDraft,
		updatedAt: new Date().toISOString(),
	});

	const grounding = analyzeDeliverableGrounding(
		updated.draftMarkdown,
		updated.frontier,
		snapshot.propositions,
		epistemicStates,
	);

	return { mission: updated, grounding };
}

export async function repruneMissionRecord(
	id: string,
	options?: { objective?: string; keywords?: string[]; sourceIds?: string[]; synthesizeGaps?: boolean },
): Promise<{
	mission: MissionRecord;
	prunedOutCount: number;
	matchedGoalNodeIds: string[];
	grounding: DeliverableGroundingReport;
	analysisErrors?: string[];
} | null> {
	const existing = getMission(id);
	if (!existing) return null;

	const objective =
		typeof options?.objective === "string" && options.objective.trim().length > 0
			? options.objective.trim()
			: existing.objective;
	const sourceIds = Array.isArray(options?.sourceIds)
		? [...new Set(options.sourceIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0))]
		: existing.sourceIds;

	const snapshot = graphView();
	const review = reviewView();
	const epistemicStates = collectMissionEpistemicStates(snapshot.propositions);

	const pickerSources = collectMissionPickerSources();
	const fileSources: Record<string, string> = { ...snapshot.fileSources };
	for (const s of pickerSources) {
		if (!fileSources[s.id]) fileSources[s.id] = s.filePath;
	}

	const analysisErrors: string[] = [];
	const recallHits = await missionRecall(objective, analysisErrors);

	// Preserve non-graph manual gap items if user previously added/verified them and graph still lacks them
	const preservedManualGaps = existing.frontier.filter(
		(f) => !f.nodeId && f.id.startsWith("frontier_gap_") && f.readiness === "verified",
	);

	let result = pruneMissionFrontier({
		objective,
		title: existing.title,
		keywords: options?.keywords,
		deliverableType: existing.deliverableType,
		nodes: snapshot.propositions,
		chains: snapshot.chains,
		reviewItems: review.scheduled,
		recallHits,
		sourceIds,
		fileSources,
		epistemicStates,
	});

	if (options?.synthesizeGaps && result.matchedGoalNodeIds.length < 2) {
		const synthesizedGaps = await missionGaps(objective, result.frontier, analysisErrors);
		if (synthesizedGaps.length > 0) {
			result = pruneMissionFrontier({
				objective,
				title: existing.title,
				keywords: options?.keywords,
				deliverableType: existing.deliverableType,
				nodes: snapshot.propositions,
				chains: snapshot.chains,
				reviewItems: review.scheduled,
				recallHits,
				sourceIds,
				fileSources,
				epistemicStates,
				synthesizedGaps,
			});
		}
	}

	const mergedFrontier = [...result.frontier];
	const seenIds = new Set(mergedFrontier.map((item) => item.id));
	for (const kept of preservedManualGaps) {
		if (!seenIds.has(kept.id)) {
			mergedFrontier.push(kept);
			seenIds.add(kept.id);
		}
	}

	const targetLang = effectiveGraphLanguage();
	const updated = saveMission({
		...existing,
		objective,
		sourceIds,
		frontier: sanitizeMissionFrontierSourceRefs(mergedFrontier, readLibraryDisplayNames(), targetLang),
		prunedOutCount: result.prunedOutCount,
		updatedAt: new Date().toISOString(),
	});

	const grounding = analyzeDeliverableGrounding(
		updated.draftMarkdown,
		updated.frontier,
		snapshot.propositions,
		epistemicStates,
	);

	return {
		mission: updated,
		prunedOutCount: result.prunedOutCount,
		matchedGoalNodeIds: result.matchedGoalNodeIds,
		grounding,
		...(analysisErrors.length ? { analysisErrors } : {}),
	};
}
