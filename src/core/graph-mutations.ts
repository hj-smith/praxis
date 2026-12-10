/**
 * Append-Only Graph Mutation Ledger + Epistemic Trust Derivation + Historical Reconstruction
 *
 * Pure browser-safe TypeScript module (no Node builtins, no store/server/agent imports).
 */

import type { CoverageEntry, GraphChain, GraphNode, NotesSource, Position, ProvenancePoint, SessionCheckpoint } from "./contracts.ts";
import type { SourcePlacement } from "./source-organization.ts";
import type { GraphRowChanges } from "./graph-refactor.ts";

// ─── Graph Lifecycle Mutation Ledger (`mutations.jsonl`) ────────────────────

export type GraphMutationKind =
	| "merge"
	| "simplify"
	| "delete-node"
	| "delete-chain"
	| "delete-session"
	| "delete-sources"
	| "refactor"
	| "undo-refactor"
	| "structure-rows"
	| "restore";

export interface GraphMutationRecord {
	id: string;
	kind: GraphMutationKind;
	/** ISO-8601 timestamp when this mutation occurred. */
	at: string;
	/** Originating chat session ID or notes source ID (`src_...`) when applicable. */
	sourceId?: string;
	/** Newly created proposition node IDs (`merge`). */
	addedNodeIds?: string[];
	/** Existing proposition node IDs that received link-appends (`merge`). */
	linkedNodeIds?: string[];
	/** Newly asserted chain IDs (`merge`). */
	addedChainIds?: string[];
	/** Full snapshots of removed propositions and reasoning chains for history. */
	deletedNodes?: GraphNode[];
	deletedChains?: GraphChain[];
	/** Raw ledger lines in ledger order (restore re-appends them verbatim). */
	deletedNodeLines?: GraphNode[];
	deletedChainLines?: GraphChain[];
	/** Layout entries removed along with deleted content. */
	positions?: Record<string, Position>;
	restoredMutationId?: string;
	restoredNodeIds?: string[];
	restoredChainIds?: string[];
	/** Atomic structural patch, with raw assertion rows retained for undo. */
	changes?: GraphRowChanges;
	/** Optional diagnostic summary. */
	note?: string;
}

export interface SourceDeletionMutation extends GraphMutationRecord {
	kind: "delete-sources";
	sourceIds: string[];
	/** Labels at deletion time, even when the source record is no longer live. */
	sourceLabels?: Record<string, string>;
	deletedNodes: GraphNode[];
	deletedChains: GraphChain[];
	deletedNodeLines: GraphNode[];
	deletedChainLines: GraphChain[];
	strippedNodeLines: [GraphNode, GraphNode][];
	strippedChainLines: [GraphChain, GraphChain][];
	/** Which stripped node pairs contain a definition rather than a link row. */
	strippedNodeHeadIndexes?: number[];
	/** Definitions for surviving nodes whose link rows could be restored on their own. */
	survivingNodeHeads?: Record<string, GraphNode>;
	coverage: CoverageEntry[];
	checkpoints: SessionCheckpoint[];
	notesSources: NotesSource[];
	placements: Record<string, SourcePlacement>;
	trashedChatIds: string[];
	positions: Record<string, Position>;
}

export function isSourceDeletionMutation(m: GraphMutationRecord): m is SourceDeletionMutation {
	return m.kind === "delete-sources";
}

/** Pure browser-safe `mut_` + 12 hex characters generator. */
export function newGraphMutationId(): string {
	const bytes = new Uint8Array(6);
	if (typeof globalThis.crypto?.getRandomValues === "function") {
		globalThis.crypto.getRandomValues(bytes);
	} else {
		for (let i = 0; i < bytes.length; i++) {
			bytes[i] = Math.floor(Math.random() * 256);
		}
	}
	let hex = "";
	for (const b of bytes) hex += b.toString(16).padStart(2, "0");
	return `mut_${hex}`;
}

// ─── Epistemic Verification & Contradiction Ledger (`epistemic.jsonl`) ──────

export type EpistemicStatus = "unverified" | "verified" | "disputed";

export interface EpistemicRecord {
	nodeId: string;
	status: EpistemicStatus;
	conflictWith?: string[];
	scopeConditions?: string[];
	rejectedFallacies?: string[];
	refinedStatement?: string;
	reason?: string;
	verifiedBy: string;
	arenaSessionId?: string;
	verdict?: "verified" | "conditional" | "refuted";
	updatedAt: string;
}

/**
 * Shape appended by `src/server/arena.ts` when an Adversarial Epistemic Arena
 * verdict is adjudicated. Both direct `EpistemicRecord` rows and Arena rows
 * share `LEDGER_FILES.epistemic` and normalize cleanly into `EpistemicRecord`.
 */
export interface ArenaEpistemicLedgerRow {
	id: string;
	arenaSessionId: string;
	targetNodeId?: string;
	sourceId?: string;
	verdict: "verified" | "conditional" | "refuted";
	refinedStatement: string;
	scopeConditions: string[];
	rejectedFallacies: string[];
	createdAt: string;
}

export type EpistemicLedgerInput = EpistemicRecord | ArenaEpistemicLedgerRow;

export interface PotentialContradiction {
	nodeA: string;
	nodeB: string;
	reason: string;
	similarity: number;
}

export interface EpistemicTransition {
	nodeId: string;
	beforeStatus?: EpistemicStatus;
	afterStatus?: EpistemicStatus;
	beforeScopeConditions?: string[];
	afterScopeConditions?: string[];
	record?: EpistemicRecord;
}

export interface GraphDiff {
	fromMs: number;
	toMs: number;
	before: { nodes: GraphNode[]; chains: GraphChain[] };
	after: { nodes: GraphNode[]; chains: GraphChain[] };
	addedNodes: GraphNode[];
	removedNodes: GraphNode[];
	addedChains: GraphChain[];
	removedChains: GraphChain[];
	epistemicChanges: EpistemicTransition[];
	mutations: GraphMutationRecord[];
}

// ─── Strict Runtime Type Guards & Normalizers ───────────────────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isString(v: unknown): v is string {
	return typeof v === "string";
}

function isStringArray(v: unknown): v is string[] {
	return Array.isArray(v) && v.every(isString);
}

function isProvenancePoint(v: unknown): v is ProvenancePoint {
	return isRecord(v) && isString(v.chatId) && isString(v.messageId);
}

function isSnapshotNode(v: unknown): v is GraphNode {
	return (
		isRecord(v) &&
		isString(v.id) &&
		isString(v.name) &&
		isString(v.statement) &&
		isStringArray(v.aliases) &&
		isString(v.createdAt) &&
		Array.isArray(v.provenance) &&
		v.provenance.every(isProvenancePoint)
	);
}

function isSnapshotChain(v: unknown): v is GraphChain {
	return (
		isRecord(v) &&
		isString(v.id) &&
		isStringArray(v.premises) &&
		v.premises.length > 0 &&
		isString(v.conclusion) &&
		Array.isArray(v.provenance) &&
		v.provenance.every(isProvenancePoint) &&
		isString(v.createdAt)
	);
}

const VALID_MUTATION_KINDS: ReadonlySet<string> = new Set([
	"merge",
	"simplify",
	"delete-node",
	"delete-chain",
	"delete-session",
	"delete-sources",
	"restore",
	"refactor",
	"undo-refactor",
	"structure-rows",
]);

export function isGraphMutationRecord(v: unknown): v is GraphMutationRecord {
	if (!isRecord(v)) return false;
	if (!isString(v.id) || !isString(v.kind) || !VALID_MUTATION_KINDS.has(v.kind) || !isString(v.at)) {
		return false;
	}
	if (v.sourceId !== undefined && !isString(v.sourceId)) return false;
	if (v.addedNodeIds !== undefined && !isStringArray(v.addedNodeIds)) return false;
	if (v.linkedNodeIds !== undefined && !isStringArray(v.linkedNodeIds)) return false;
	if (v.addedChainIds !== undefined && !isStringArray(v.addedChainIds)) return false;
	if (v.deletedNodes !== undefined && (!Array.isArray(v.deletedNodes) || !v.deletedNodes.every(isSnapshotNode))) {
		return false;
	}
	if (v.deletedChains !== undefined && (!Array.isArray(v.deletedChains) || !v.deletedChains.every(isSnapshotChain))) {
		return false;
	}
	if (v.deletedNodeLines !== undefined && (!Array.isArray(v.deletedNodeLines) || !v.deletedNodeLines.every(isSnapshotNode))) return false;
	if (v.deletedChainLines !== undefined && (!Array.isArray(v.deletedChainLines) || !v.deletedChainLines.every(isSnapshotChain))) return false;
	if (v.positions !== undefined && (!isRecord(v.positions) || !Object.values(v.positions).every(
		(p) => isRecord(p) && Number.isFinite(p.x) && Number.isFinite(p.y),
	))) return false;
	if ((v.kind === "restore" || v.restoredMutationId !== undefined) && !isString(v.restoredMutationId)) return false;
	if (v.restoredNodeIds !== undefined && !isStringArray(v.restoredNodeIds)) return false;
	if (v.restoredChainIds !== undefined && !isStringArray(v.restoredChainIds)) return false;
	if (v.note !== undefined && !isString(v.note)) return false;
	if (v.kind === "refactor" || v.kind === "undo-refactor" || v.kind === "structure-rows" || (v.kind === "restore" && v.changes !== undefined)) {
		const validChanges = (rows: unknown, valid: (row: unknown) => boolean) =>
			Array.isArray(rows) && rows.every((row) => isRecord(row) && isString(row.id) &&
				Array.isArray(row.before) && row.before.every(valid) &&
				Array.isArray(row.after) && row.after.every(valid));
		return isRecord(v.changes) && validChanges(v.changes.nodes, isSnapshotNode) && validChanges(v.changes.chains, isSnapshotChain)
			&& (v.changes.sources === undefined || validChanges(v.changes.sources, (row) =>
				isRecord(row) && isString(row.id) && isString(row.filePath) && isString(row.importedAt)));
	}
	return v.kind !== "delete-sources" || hasSourceDeletionSnapshot(v);
}

function hasSourceDeletionSnapshot(v: Record<string, unknown>): boolean {
	const isPair = (row: unknown, isLine: (value: unknown) => boolean) =>
		Array.isArray(row) && row.length === 2 && row.every(isLine);
	const isCheckpoint = (row: unknown) => isRecord(row) && isString(row.chatId) && isString(row.foldedAt);
	return isStringArray(v.sourceIds)
		&& (v.sourceLabels === undefined || (isRecord(v.sourceLabels) && Object.values(v.sourceLabels).every(isString)))
		&& Array.isArray(v.deletedNodes) && Array.isArray(v.deletedChains)
		&& Array.isArray(v.deletedNodeLines) && Array.isArray(v.deletedChainLines)
		&& Array.isArray(v.strippedNodeLines) && v.strippedNodeLines.every((row) => isPair(row, isSnapshotNode))
		&& Array.isArray(v.strippedChainLines) && v.strippedChainLines.every((row) => isPair(row, isSnapshotChain))
		&& (v.strippedNodeHeadIndexes === undefined || (Array.isArray(v.strippedNodeHeadIndexes) && v.strippedNodeHeadIndexes.every(Number.isInteger)))
		&& (v.survivingNodeHeads === undefined || (isRecord(v.survivingNodeHeads) && Object.values(v.survivingNodeHeads).every(isSnapshotNode)))
		&& Array.isArray(v.coverage) && v.coverage.every((row) => isRecord(row) && isCheckpoint(row) && isString(row.fp) && typeof row.tokens === "number")
		&& Array.isArray(v.checkpoints) && v.checkpoints.every(isCheckpoint)
		&& Array.isArray(v.notesSources) && v.notesSources.every((row) => isRecord(row) && isString(row.id) && isString(row.filePath) && isString(row.importedAt))
		&& isRecord(v.placements) && Object.values(v.placements).every((row) => isRecord(row)
			&& (row.folderId === null || isString(row.folderId)) && (row.name === undefined || isString(row.name)))
		&& isStringArray(v.trashedChatIds) && isRecord(v.positions);
}

const VALID_EPISTEMIC_STATUSES: ReadonlySet<string> = new Set([
	"unverified",
	"verified",
	"disputed",
]);

const VALID_ARENA_VERDICTS: ReadonlySet<string> = new Set([
	"verified",
	"conditional",
	"refuted",
]);

export function isEpistemicStatus(v: unknown): v is EpistemicStatus {
	return isString(v) && VALID_EPISTEMIC_STATUSES.has(v);
}

export function isDirectEpistemicRecord(v: unknown): v is EpistemicRecord {
	if (!isRecord(v)) return false;
	if (!isString(v.nodeId) || !isEpistemicStatus(v.status) || !isString(v.verifiedBy) || !isString(v.updatedAt)) {
		return false;
	}
	if (v.conflictWith !== undefined && !isStringArray(v.conflictWith)) return false;
	if (v.scopeConditions !== undefined && !isStringArray(v.scopeConditions)) return false;
	if (v.rejectedFallacies !== undefined && !isStringArray(v.rejectedFallacies)) return false;
	if (v.refinedStatement !== undefined && !isString(v.refinedStatement)) return false;
	if (v.reason !== undefined && !isString(v.reason)) return false;
	if (v.arenaSessionId !== undefined && !isString(v.arenaSessionId)) return false;
	return true;
}

export function isArenaEpistemicLedgerRow(v: unknown): v is ArenaEpistemicLedgerRow {
	if (!isRecord(v)) return false;
	if (
		!isString(v.id) ||
		!isString(v.arenaSessionId) ||
		!isString(v.verdict) ||
		!VALID_ARENA_VERDICTS.has(v.verdict) ||
		!isString(v.refinedStatement) ||
		!isStringArray(v.scopeConditions) ||
		!isStringArray(v.rejectedFallacies) ||
		!isString(v.createdAt)
	) {
		return false;
	}
	if (v.targetNodeId !== undefined && !isString(v.targetNodeId)) return false;
	if (v.sourceId !== undefined && !isString(v.sourceId)) return false;
	return true;
}

export function isEpistemicLedgerInput(v: unknown): v is EpistemicLedgerInput {
	return isDirectEpistemicRecord(v) || isArenaEpistemicLedgerRow(v);
}

/**
 * Normalize either a direct `EpistemicRecord` row or an Arena `EpistemicLedgerRecord`
 * row into a canonical `EpistemicRecord`:
 * - Arena `"verified" | "conditional"` -> `status: "verified"` (carrying `scopeConditions`)
 * - Arena `"refuted"` -> `status: "disputed"` (carrying `rejectedFallacies` & `scopeConditions`)
 */
export function normalizeEpistemicRecord(input: unknown): EpistemicRecord | null {
	if (isDirectEpistemicRecord(input)) {
		return {
			nodeId: input.nodeId,
			status: input.status,
			...(input.conflictWith ? { conflictWith: [...new Set(input.conflictWith.filter(Boolean))] } : {}),
			...(input.scopeConditions ? { scopeConditions: [...input.scopeConditions] } : {}),
			...(input.rejectedFallacies ? { rejectedFallacies: [...input.rejectedFallacies] } : {}),
			...(input.refinedStatement ? { refinedStatement: input.refinedStatement } : {}),
			...(input.reason ? { reason: input.reason } : {}),
			verifiedBy: input.verifiedBy,
			...(input.arenaSessionId ? { arenaSessionId: input.arenaSessionId } : {}),
			...(input.verdict && VALID_ARENA_VERDICTS.has(input.verdict) ? { verdict: input.verdict } : {}),
			updatedAt: input.updatedAt,
		};
	}
	if (isArenaEpistemicLedgerRow(input)) {
		const status: EpistemicStatus = input.verdict === "refuted" ? "disputed" : "verified";
		const reason =
			input.verdict === "refuted"
				? input.rejectedFallacies[0] ?? input.refinedStatement
				: input.scopeConditions.length > 0
					? `${input.refinedStatement} (${input.scopeConditions.join("; ")})`
					: input.refinedStatement;
		return {
			nodeId: input.targetNodeId ?? "",
			status,
			...(input.scopeConditions.length > 0 ? { scopeConditions: [...input.scopeConditions] } : {}),
			...(input.rejectedFallacies.length > 0 ? { rejectedFallacies: [...input.rejectedFallacies] } : {}),
			refinedStatement: input.refinedStatement,
			reason,
			verifiedBy: "arena",
			arenaSessionId: input.arenaSessionId,
			verdict: input.verdict,
			updatedAt: input.createdAt,
		};
	}
	return null;
}

// ─── Lightweight Negation & Antonym Contradiction Detector ──────────────────

const EN_STOPWORDS: ReadonlySet<string> = new Set([
	"the", "a", "an", "of", "in", "on", "at", "to", "for", "with", "by", "from",
	"and", "or", "as", "is", "are", "was", "were", "be", "been", "being", "it",
	"its", "this", "that", "these", "those", "when", "where", "which", "who",
	"into", "under", "over", "than", "then", "so", "such", "can", "may", "will",
	"would", "could", "should", "has", "have", "had", "do", "does", "did", "their",
	"they", "them", "we", "you", "if", "while", "during", "through", "between",
	"within", "across", "per", "via", "each", "every", "all", "any", "both",
]);

const EN_NEGATION_WORDS: ReadonlySet<string> = new Set([
	"not", "no", "never", "cannot", "cant", "doesnt", "dont", "isnt", "arent",
	"wont", "neither", "none", "impossible", "unable", "fails", "fail",
	"unaffected", "independent",
]);

const EN_NEGATION_REGEX =
	/\b(?:not|no|never|cannot|can't|doesn't|don't|isn't|aren't|won't|neither|none|impossible|unable\s+to|fails?\s+to|independent\s+of|unaffected\s+by|zero\s+effect)\b/i;

const ZH_NEGATION_REGEX =
	/(?:无法|不能|不会|并非|无关|不随|不可能|没有|禁止|不成立|失效|不是|不(?:能|会|可|再|成)?)/;

interface AntonymAxis {
	id: string;
	positiveEn: ReadonlySet<string>;
	negativeEn: ReadonlySet<string>;
	positiveZh: RegExp;
	negativeZh: RegExp;
}

const ANTONYM_AXES: readonly AntonymAxis[] = [
	{
		id: "magnitude",
		positiveEn: new Set([
			"increase", "increases", "increasing", "increased", "increas",
			"raise", "raises", "raising", "raised", "rais",
			"higher", "accelerate", "accelerates", "accelerating", "acceler",
			"enhance", "enhances", "enhancing", "enhanc",
			"promote", "promotes", "promoting", "promot",
			"amplify", "amplifies", "grow", "grows", "rise", "rises",
		]),
		negativeEn: new Set([
			"decrease", "decreases", "decreasing", "decreased", "decreas",
			"lower", "lowers", "lowering",
			"reduce", "reduces", "reducing", "reduced", "reduc",
			"slow", "slows", "slowing",
			"inhibit", "inhibits", "inhibiting", "inhibit",
			"suppress", "suppresses", "suppressing",
			"diminish", "diminishes", "drop", "drops", "shrink", "shrinks",
		]),
		positiveZh: /(?:提高|增加|升高|加快|加速|促进|增强|放大|上升|增大|成正比|正相关)/,
		negativeZh: /(?:降低|减少|下降|减慢|减速|抑制|削弱|缩小|减小|成反比|负相关)/,
	},
	{
		id: "reversibility",
		positiveEn: new Set(["reversible", "revers", "recoverable", "elastic"]),
		negativeEn: new Set(["irreversible", "irrevers", "unrecoverable", "inelastic", "permanent"]),
		positiveZh: /(?:(?<!不)可逆|可恢复|弹性)/,
		negativeZh: /(?:不可逆|不可恢复|永久锁死)/,
	},
	{
		id: "conservation",
		positiveEn: new Set(["conserved", "conserv", "invariant", "constant", "preserved"]),
		negativeEn: new Set(["violated", "violat", "broken", "nonconserved", "depleted"]),
		positiveZh: /(?:(?<!不)守恒|恒定|保持不变)/,
		negativeZh: /(?:不守恒|破缺|被破坏)/,
	},
	{
		id: "linearity",
		positiveEn: new Set(["linear", "proportional"]),
		negativeEn: new Set(["nonlinear", "exponential", "sublinear", "saturated"]),
		positiveZh: /(?:(?<!非)线性)/,
		negativeZh: /(?:非线性|指数级|饱和失真)/,
	},
];

const ALL_POLE_STEMS: ReadonlySet<string> = new Set(
	ANTONYM_AXES.flatMap((axis) => [...axis.positiveEn, ...axis.negativeEn]),
);

function stemEnglishToken(word: string): string {
	let w = word.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
	if (w.length < 2) return "";
	if (w.length >= 6 && w.endsWith("ies")) w = `${w.slice(0, -3)}y`;
	else if (w.length >= 6 && w.endsWith("ing")) w = w.slice(0, -3);
	else if (w.length >= 5 && w.endsWith("ed")) w = w.slice(0, -2);
	else if (w.length >= 5 && w.endsWith("es")) w = w.slice(0, -2);
	else if (w.length >= 5 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
	return w;
}

interface AnalyzedProposition {
	node: GraphNode;
	hasNegation: boolean;
	/** Full content tokens (excluding stopwords & negation words). */
	contentTokens: Set<string>;
	/** Subject/domain tokens (also excluding directional pole words). */
	subjectTokens: Set<string>;
	/** Effective polarity (+1 or -1) per antonym axis, accounting for negation flip. */
	axisPolarity: Map<string, 1 | -1>;
}

function stripScopeAnnotation(statement: string): string {
	return statement
		.replace(/\[Scope:[^\]]*\]/gi, "")
		.replace(/（适用边界：[^）]*）/g, "")
		.trim();
}

function analyzeProposition(node: GraphNode): AnalyzedProposition {
	const cleanStmt = stripScopeAnnotation(node.statement);
	const fullText = `${node.name} ${cleanStmt}`;
	const hasEnNeg = EN_NEGATION_REGEX.test(cleanStmt);
	const hasZhNeg = ZH_NEGATION_REGEX.test(cleanStmt);
	const hasNegation = hasEnNeg || hasZhNeg;

	const contentTokens = new Set<string>();
	const subjectTokens = new Set<string>();
	const rawEnWords = fullText.toLowerCase().match(/[a-z0-9][a-z0-9'-]*/g) ?? [];

	for (const raw of rawEnWords) {
		const plain = raw.replace(/'/g, "");
		if (EN_STOPWORDS.has(plain) || EN_NEGATION_WORDS.has(plain)) continue;
		const stem = stemEnglishToken(plain);
		if (stem.length < 2 || EN_STOPWORDS.has(stem) || EN_NEGATION_WORDS.has(stem)) continue;
		contentTokens.add(stem);
		if (!ALL_POLE_STEMS.has(plain) && !ALL_POLE_STEMS.has(stem)) {
			subjectTokens.add(stem);
		}
	}

	// Extract Chinese 2-character bigrams after stripping negation & punctuation
	const zhCleaned = fullText
		.replace(/(?:无法|不能|不会|并非|无关|不随|不可能|没有|禁止|不是|不)/g, " ")
		.replace(/[^\u4e00-\u9fff]+/g, " ")
		.trim();
	const zhPoleStrip = zhCleaned
		.replace(/(?:提高|增加|升高|加快|加速|促进|增强|放大|上升|增大|降低|减少|下降|减慢|减速|抑制|削弱|缩小|减小)/g, " ");

	for (const seg of zhCleaned.split(/\s+/)) {
		if (seg.length === 1) {
			contentTokens.add(seg);
		} else {
			for (let i = 0; i < seg.length - 1; i++) {
				contentTokens.add(seg.slice(i, i + 2));
			}
		}
	}
	for (const seg of zhPoleStrip.split(/\s+/)) {
		if (!seg) continue;
		if (seg.length === 1) {
			subjectTokens.add(seg);
		} else {
			for (let i = 0; i < seg.length - 1; i++) {
				subjectTokens.add(seg.slice(i, i + 2));
			}
		}
	}

	const axisPolarity = new Map<string, 1 | -1>();
	const lowerStmt = cleanStmt.toLowerCase();
	for (const axis of ANTONYM_AXES) {
		// Collect ordered directional/property poles across the statement:
		// product of poles captures exact monotonic parity (e.g. "Higher (+1) X decreases (-1) Y" => -1,
		// "Lower (-1) X decreases (-1) Y" => +1, "Higher (+1) X increases (+1) Y" => +1).
		const poles: Array<1 | -1> = [];
		const enTokensInStmt = lowerStmt.match(/[a-z0-9][a-z0-9'-]*/g) ?? [];
		for (const raw of enTokensInStmt) {
			const plain = raw.replace(/'/g, "");
			const stem = stemEnglishToken(plain);
			const isPos = axis.positiveEn.has(plain) || axis.positiveEn.has(stem);
			const isNeg = axis.negativeEn.has(plain) || axis.negativeEn.has(stem);
			if (isPos && !isNeg) poles.push(1);
			else if (isNeg && !isPos) poles.push(-1);
		}
		const posZhMatches = cleanStmt.match(new RegExp(axis.positiveZh.source, "g")) ?? [];
		const negZhMatches = cleanStmt.match(new RegExp(axis.negativeZh.source, "g")) ?? [];
		for (let k = 0; k < posZhMatches.length; k++) poles.push(1);
		for (let k = 0; k < negZhMatches.length; k++) poles.push(-1);

		if (poles.length > 0) {
			let parity: 1 | -1 = 1;
			for (const p of poles) {
				parity = (parity * p) as 1 | -1;
			}
			if (hasNegation) parity = (parity * -1) as 1 | -1;
			axisPolarity.set(axis.id, parity);
		}
	}

	return {
		node,
		hasNegation,
		contentTokens,
		subjectTokens,
		axisPolarity,
	};
}

function jaccardAndIntersection(a: ReadonlySet<string>, b: ReadonlySet<string>): { jaccard: number; shared: number } {
	if (a.size === 0 || b.size === 0) return { jaccard: 0, shared: 0 };
	let shared = 0;
	for (const item of a) {
		if (b.has(item)) shared++;
	}
	const union = a.size + b.size - shared;
	return { jaccard: union === 0 ? 0 : shared / union, shared };
}

/**
 * Lightweight deterministic negation & directional-antonym contradiction detector.
 * Identifies pairs of propositions asserting opposite polarity over strongly overlapping
 * subject/mechanism vocabulary while ignoring co-premises or direct entailments in `chains`.
 */
export function detectPotentialContradictions(
	nodes: readonly GraphNode[],
	chains: readonly GraphChain[] = [],
): PotentialContradiction[] {
	const propositions = nodes.filter((n) => !n.id.startsWith("arg_"));
	if (propositions.length < 2) return [];

	// Pairs linked directly in the same derivation step (premise -> conclusion or co-premises)
	// represent structured causal dependencies rather than mutual contradictions.
	const linkedPairs = new Set<string>();
	const pairKey = (x: string, y: string): string => (x < y ? `${x}\u0000${y}` : `${y}\u0000${x}`);
	for (const chain of chains) {
		for (const p of chain.premises) {
			linkedPairs.add(pairKey(p, chain.conclusion));
		}
		for (let i = 0; i < chain.premises.length; i++) {
			for (let j = i + 1; j < chain.premises.length; j++) {
				linkedPairs.add(pairKey(chain.premises[i]!, chain.premises[j]!));
			}
		}
	}

	const analyzed = propositions.map(analyzeProposition);
	const results: PotentialContradiction[] = [];

	for (let i = 0; i < analyzed.length; i++) {
		for (let j = i + 1; j < analyzed.length; j++) {
			const a = analyzed[i]!;
			const b = analyzed[j]!;
			if (linkedPairs.has(pairKey(a.node.id, b.node.id))) continue;

			// Check 1: Explicit opposite antonym axis over shared subject tokens
			let oppositeAxis: string | null = null;
			for (const [axisId, polA] of a.axisPolarity) {
				const polB = b.axisPolarity.get(axisId);
				if (polB !== undefined && polA !== polB) {
					oppositeAxis = axisId;
					break;
				}
			}

			if (oppositeAxis !== null) {
				const sub = jaccardAndIntersection(a.subjectTokens, b.subjectTokens);
				if (sub.shared >= 2 && sub.jaccard >= 0.35) {
					const [nodeA, nodeB] = a.node.id < b.node.id ? [a.node.id, b.node.id] : [b.node.id, a.node.id];
					results.push({
						nodeA,
						nodeB,
						reason: `Opposite ${oppositeAxis} polarity on shared mechanism ("${a.node.name}" vs "${b.node.name}")`,
						similarity: Number(sub.jaccard.toFixed(3)),
					});
					continue;
				}
			}

			// Check 2: Direct negation vs affirmative over high content-token overlap
			if (a.hasNegation !== b.hasNegation) {
				const content = jaccardAndIntersection(a.contentTokens, b.contentTokens);
				if (content.shared >= 2 && content.jaccard >= 0.4) {
					const [nodeA, nodeB] = a.node.id < b.node.id ? [a.node.id, b.node.id] : [b.node.id, a.node.id];
					results.push({
						nodeA,
						nodeB,
						reason: `Negation clash on shared proposition terms ("${a.node.name}" vs "${b.node.name}")`,
						similarity: Number(content.jaccard.toFixed(3)),
					});
				}
			}
		}
	}

	return results.sort((x, y) => x.nodeA.localeCompare(y.nodeA) || x.nodeB.localeCompare(y.nodeB));
}

// ─── Epistemic Trust Derivation (`deriveEpistemicMap`) ──────────────────────

function defaultEpistemicForNode(node: GraphNode): EpistemicRecord {
	const hasTeachingProvenance = node.provenance.some(
		(pt) => pt.chatId.trim().length > 0 && !pt.chatId.startsWith("src_"),
	);
	if (hasTeachingProvenance) {
		return {
			nodeId: node.id,
			status: "verified",
			verifiedBy: "teaching",
			updatedAt: node.createdAt,
		};
	}
	return {
		nodeId: node.id,
		status: "unverified",
		verifiedBy: node.provenance.length > 0 ? "notes-import" : "unattributed",
		reason: "Imported from external source [unverified source]",
		updatedAt: node.createdAt,
	};
}

function parseTimestampOrZero(iso: string): number {
	const t = Date.parse(iso);
	return Number.isFinite(t) ? t : 0;
}

/**
 * Derive the current epistemic state map over `nodes`:
 * 1. Baseline: nodes with ONLY `src_*` (or empty) provenance default `"unverified"`;
 *    nodes with teaching/session provenance default `"verified"`.
 * 2. Automatic contradiction pass (`detectPotentialContradictions(nodes, chains)`):
 *    flags un-adjudicated opposing propositions as `"disputed"` with symmetric `conflictWith`.
 * 3. Ledger replay: chronologically applies both direct `EpistemicRecord` rows and
 *    Arena `EpistemicLedgerRecord` rows, enforcing symmetric `conflictWith` links
 *    and allowing later verifications/conditional verdicts to resolve earlier disputes.
 */
export function deriveEpistemicMap(
	nodes: readonly GraphNode[],
	epistemicLines: readonly unknown[] = [],
	chains: readonly GraphChain[] = [],
): Record<string, EpistemicRecord> {
	const propositions = nodes.filter((n) => !n.id.startsWith("arg_"));
	const byId = new Map<string, GraphNode>(propositions.map((n) => [n.id, n]));
	const state = new Map<string, EpistemicRecord>();
	const explicitStatus = new Map<string, EpistemicStatus>();

	for (const node of propositions) {
		state.set(node.id, defaultEpistemicForNode(node));
	}

	// Step 2: Lightweight contradiction pass (baseline before explicit ledger adjudications)
	const detected = detectPotentialContradictions(propositions, chains);
	for (const item of detected) {
		const recA = state.get(item.nodeA);
		const recB = state.get(item.nodeB);
		if (!recA || !recB) continue;
		const nodeA = byId.get(item.nodeA)!;
		const nodeB = byId.get(item.nodeB)!;
		const latestCreated =
			parseTimestampOrZero(nodeA.createdAt) >= parseTimestampOrZero(nodeB.createdAt)
				? nodeA.createdAt
				: nodeB.createdAt;

		const conflictsA = new Set(recA.conflictWith ?? []);
		conflictsA.add(item.nodeB);
		state.set(item.nodeA, {
			...recA,
			status: "disputed",
			conflictWith: [...conflictsA].sort(),
			reason: item.reason,
			verifiedBy: "detector",
			updatedAt: latestCreated,
		});

		const conflictsB = new Set(recB.conflictWith ?? []);
		conflictsB.add(item.nodeA);
		state.set(item.nodeB, {
			...recB,
			status: "disputed",
			conflictWith: [...conflictsB].sort(),
			reason: item.reason,
			verifiedBy: "detector",
			updatedAt: latestCreated,
		});
	}

	// Step 3: Normalize & sort ledger rows chronologically (ties keep append order)
	const normalized = epistemicLines
		.map((raw, index) => ({ rec: normalizeEpistemicRecord(raw), index }))
		.filter((entry): entry is { rec: EpistemicRecord; index: number } =>
			entry.rec !== null && entry.rec.nodeId.length > 0 && state.has(entry.rec.nodeId),
		)
		.sort(
			(a, b) =>
				parseTimestampOrZero(a.rec.updatedAt) - parseTimestampOrZero(b.rec.updatedAt) ||
				a.index - b.index,
		);

	for (const { rec } of normalized) {
		const prev = state.get(rec.nodeId)!;
		const validConflicts = (rec.conflictWith ?? []).filter(
			(peerId) => peerId !== rec.nodeId && state.has(peerId),
		);

		if (rec.status === "disputed") {
			// Merge any new explicit conflictWith targets and mirror symmetrically
			const mergedConflicts = new Set<string>(
				rec.conflictWith !== undefined ? validConflicts : (prev.conflictWith ?? []),
			);
			state.set(rec.nodeId, {
				...prev,
				...rec,
				...(mergedConflicts.size > 0
					? { conflictWith: [...mergedConflicts].sort() }
					: { conflictWith: undefined }),
			});
			explicitStatus.set(rec.nodeId, "disputed");

			for (const peerId of mergedConflicts) {
				const peer = state.get(peerId)!;
				const peerConflicts = new Set(peer.conflictWith ?? []);
				peerConflicts.add(rec.nodeId);
				state.set(peerId, {
					...peer,
					status: "disputed",
					conflictWith: [...peerConflicts].sort(),
					reason: peer.reason ?? rec.reason ?? `Disputed in relation to ${rec.nodeId}`,
					updatedAt:
						parseTimestampOrZero(rec.updatedAt) >= parseTimestampOrZero(peer.updatedAt)
							? rec.updatedAt
							: peer.updatedAt,
				});
			}
		} else {
			// Status is "verified" or "unverified": resolves prior conflict links unless conflictWith was explicitly kept
			const oldConflicts = prev.conflictWith ?? [];
			const keptConflicts = validConflicts;

			const nextRec: EpistemicRecord = {
				...prev,
				...rec,
				conflictWith: keptConflicts.length > 0 ? [...new Set(keptConflicts)].sort() : undefined,
			};
			if (nextRec.conflictWith === undefined) delete nextRec.conflictWith;
			if (rec.reason === undefined && prev.verifiedBy === "detector") delete nextRec.reason;

			state.set(rec.nodeId, nextRec);
			explicitStatus.set(rec.nodeId, rec.status);

			// Remove symmetric conflict back-links from peers when resolved
			for (const peerId of oldConflicts) {
				if (keptConflicts.includes(peerId)) continue;
				const peer = state.get(peerId);
				if (!peer) continue;
				const remaining = (peer.conflictWith ?? []).filter((id) => id !== rec.nodeId);
				if (remaining.length > 0) {
					state.set(peerId, { ...peer, conflictWith: remaining });
				} else if (explicitStatus.get(peerId) !== "disputed") {
					// Peer had no independent explicit "disputed" ruling; restore its baseline or prior explicit status
					const peerNode = byId.get(peerId)!;
					const fallback = defaultEpistemicForNode(peerNode);
					const restoredStatus = explicitStatus.get(peerId) ?? fallback.status;
					const cleaned: EpistemicRecord = {
						...peer,
						status: restoredStatus,
						verifiedBy: peer.verifiedBy === "detector" ? fallback.verifiedBy : peer.verifiedBy,
						updatedAt: rec.updatedAt,
					};
					delete cleaned.conflictWith;
					if (peer.verifiedBy === "detector") {
						if (fallback.reason) cleaned.reason = fallback.reason;
						else delete cleaned.reason;
					}
					state.set(peerId, cleaned);
				} else {
					const cleaned: EpistemicRecord = { ...peer };
					delete cleaned.conflictWith;
					state.set(peerId, cleaned);
				}
			}
		}
	}

	const out: Record<string, EpistemicRecord> = {};
	for (const [id, rec] of state) {
		out[id] = rec;
	}
	return out;
}

// ─── Historical Graph Reconstruction & Window Diffing ───────────────────────

export function canonicalChainKey(premises: readonly string[], conclusion: string): string {
	return `${[...premises].sort().join("+")}>${conclusion}`;
}

function samePoint(a: ProvenancePoint, b: ProvenancePoint): boolean {
	return a.chatId === b.chatId && a.messageId === b.messageId;
}

function mergeNodeInto(target: Map<string, GraphNode>, node: GraphNode): void {
	const existing = target.get(node.id);
	if (!existing) {
		target.set(node.id, {
			...node,
			aliases: [...node.aliases],
			provenance: [...node.provenance],
		});
		return;
	}
	// Earlier createdAt wins as canonical definition
	if (parseTimestampOrZero(node.createdAt) < parseTimestampOrZero(existing.createdAt)) {
		const aliases = [...node.aliases];
		for (const p of [existing.statement, ...existing.aliases]) {
			if (p.length > 0 && !aliases.includes(p)) aliases.push(p);
		}
		const provenance = [...node.provenance];
		for (const pt of existing.provenance) {
			if (!provenance.some((q) => samePoint(q, pt))) provenance.push(pt);
		}
		target.set(node.id, { ...node, aliases, provenance });
		return;
	}
	for (const p of [node.statement, ...node.aliases]) {
		if (p.length > 0 && p !== existing.statement && !existing.aliases.includes(p)) {
			existing.aliases.push(p);
		}
	}
	for (const pt of node.provenance) {
		if (!existing.provenance.some((q) => samePoint(q, pt))) {
			existing.provenance.push(pt);
		}
	}
}

function mergeChainInto(target: Map<string, GraphChain>, chain: GraphChain): void {
	const key = canonicalChainKey(chain.premises, chain.conclusion);
	const existing = target.get(key);
	if (!existing) {
		target.set(key, {
			...chain,
			premises: [...chain.premises],
			provenance: [...chain.provenance],
		});
		return;
	}
	if (parseTimestampOrZero(chain.createdAt) < parseTimestampOrZero(existing.createdAt)) {
		const provenance = [...chain.provenance];
		for (const pt of existing.provenance) {
			if (!provenance.some((q) => samePoint(q, pt))) provenance.push(pt);
		}
		target.set(key, {
			...chain,
			premises: [...chain.premises],
			provenance,
		});
		return;
	}
	for (const pt of chain.provenance) {
		if (!existing.provenance.some((q) => samePoint(q, pt))) {
			existing.provenance.push(pt);
		}
	}
}

/**
 * Reconstruct the proposition + chain graph as it existed at `atMs` (epoch ms):
 * - Starts from `currentNodes` and `currentChains`
 * - Walks `mutations` with `Date.parse(m.at) > atMs` in reverse chronological order,
 *   restoring `deletedNodes` and `deletedChains` that were born at or before `atMs`
 *   and dropping nodes/chains minted strictly after `atMs`
 * - Filters to nodes and live chains whose `createdAt <= atMs` and all endpoints exist.
 */
export function reconstructGraphAtTime(
	currentNodes: readonly GraphNode[],
	currentChains: readonly GraphChain[],
	mutations: readonly GraphMutationRecord[],
	atMs: number,
): { nodes: GraphNode[]; chains: GraphChain[] } {
	const nodeMap = new Map<string, GraphNode>();
	for (const node of currentNodes) {
		if (node.id.startsWith("arg_")) continue;
		mergeNodeInto(nodeMap, node);
	}

	const chainMap = new Map<string, GraphChain>();
	for (const chain of currentChains) {
		mergeChainInto(chainMap, chain);
	}

	const futureMutations = mutations
		.map((m, index) => ({ m, at: Date.parse(m.at), index }))
		.filter((entry) => Number.isFinite(entry.at) && entry.at > atMs)
		.sort((a, b) => b.at - a.at || b.index - a.index);

	for (const { m } of futureMutations) {
		if (m.changes && m.kind !== "structure-rows") {
			for (const { id, before } of m.changes.nodes) {
				nodeMap.delete(id);
				for (const node of before) mergeNodeInto(nodeMap, node);
			}
			for (const { before, after } of m.changes.chains) {
				for (const chain of after) chainMap.delete(canonicalChainKey(chain.premises, chain.conclusion));
				for (const chain of before) mergeChainInto(chainMap, chain);
			}
			continue;
		}
		if (m.kind === "restore") {
			for (const id of m.restoredNodeIds ?? []) nodeMap.delete(id);
			const restoredChains = new Set(m.restoredChainIds);
			for (const [key, chain] of chainMap) {
				if (restoredChains.has(chain.id)) chainMap.delete(key);
			}
			continue;
		}
		// Undo additions that happened strictly after `atMs` if those IDs had no prior existence
		if (m.addedNodeIds) {
			for (const addedId of m.addedNodeIds) {
				const existing = nodeMap.get(addedId);
				if (existing && Date.parse(existing.createdAt) > atMs) {
					nodeMap.delete(addedId);
				}
			}
		}
		if (m.addedChainIds && m.addedChainIds.length > 0) {
			const addedSet = new Set(m.addedChainIds);
			for (const [key, ch] of chainMap) {
				if (addedSet.has(ch.id) && Date.parse(ch.createdAt) > atMs) {
					chainMap.delete(key);
				}
			}
		}
		// Restore nodes/chains deleted or simplified away after `atMs`
		if (m.deletedNodes) {
			for (const dn of m.deletedNodes) {
				if (!dn.id.startsWith("arg_")) {
					mergeNodeInto(nodeMap, dn);
				}
			}
		}
		if (m.deletedChains) {
			for (const dc of m.deletedChains) {
				mergeChainInto(chainMap, dc);
			}
		}
	}

	const visibleNodes: GraphNode[] = [];
	const liveIds = new Set<string>();
	for (const node of nodeMap.values()) {
		const created = Date.parse(node.createdAt);
		if (Number.isFinite(created) && created <= atMs) {
			visibleNodes.push(node);
			liveIds.add(node.id);
		}
	}

	const visibleChains: GraphChain[] = [];
	for (const chain of chainMap.values()) {
		const created = Date.parse(chain.createdAt);
		if (
			Number.isFinite(created) &&
			created <= atMs &&
			liveIds.has(chain.conclusion) &&
			chain.premises.every((p) => liveIds.has(p))
		) {
			visibleChains.push(chain);
		}
	}

	return {
		nodes: visibleNodes,
		chains: visibleChains,
	};
}

function sameStringList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
	const left = a ?? [];
	const right = b ?? [];
	if (left.length !== right.length) return false;
	return left.every((item, i) => item === right[i]);
}

/**
 * Compute structural and epistemic graph changes across `[fromMs, toMs]`:
 * - Reconstructs full proposition/chain graphs at `fromMs` and `toMs`
 * - Identifies `addedNodes`, `removedNodes`, `addedChains`, `removedChains`
 * - Tracks `epistemicChanges` (status & scope-condition transitions) across `[fromMs, toMs]`
 * - Collects all `mutations` recorded in `(fromMs, toMs]`.
 */
export function diffGraphBetween(
	currentNodes: readonly GraphNode[],
	currentChains: readonly GraphChain[],
	mutations: readonly GraphMutationRecord[],
	epistemicLines: readonly unknown[],
	fromMs: number,
	toMs: number,
): GraphDiff {
	const startMs = Math.min(fromMs, toMs);
	const endMs = Math.max(fromMs, toMs);

	const before = reconstructGraphAtTime(currentNodes, currentChains, mutations, startMs);
	const after = reconstructGraphAtTime(currentNodes, currentChains, mutations, endMs);

	const beforeNodeIds = new Set(before.nodes.map((n) => n.id));
	const afterNodeIds = new Set(after.nodes.map((n) => n.id));

	const addedNodes = after.nodes.filter((n) => !beforeNodeIds.has(n.id));
	const removedNodes = before.nodes.filter((n) => !afterNodeIds.has(n.id));

	const beforeChainKeys = new Map(
		before.chains.map((c) => [canonicalChainKey(c.premises, c.conclusion), c]),
	);
	const afterChainKeys = new Map(
		after.chains.map((c) => [canonicalChainKey(c.premises, c.conclusion), c]),
	);

	const addedChains = after.chains.filter(
		(c) => !beforeChainKeys.has(canonicalChainKey(c.premises, c.conclusion)),
	);
	const removedChains = before.chains.filter(
		(c) => !afterChainKeys.has(canonicalChainKey(c.premises, c.conclusion)),
	);

	const normalizedLines = epistemicLines
		.map((raw) => normalizeEpistemicRecord(raw))
		.filter((rec): rec is EpistemicRecord => rec !== null);

	const epistemicUpToFrom = normalizedLines.filter((rec) => {
		const t = Date.parse(rec.updatedAt);
		return Number.isFinite(t) && t <= startMs;
	});
	const epistemicUpToTo = normalizedLines.filter((rec) => {
		const t = Date.parse(rec.updatedAt);
		return Number.isFinite(t) && t <= endMs;
	});

	const epBefore = deriveEpistemicMap(before.nodes, epistemicUpToFrom, before.chains);
	const epAfter = deriveEpistemicMap(after.nodes, epistemicUpToTo, after.chains);

	const unionIds = new Set<string>([...Object.keys(epBefore), ...Object.keys(epAfter)]);
	const epistemicChanges: EpistemicTransition[] = [];
	for (const nodeId of [...unionIds].sort()) {
		const prev = epBefore[nodeId];
		const next = epAfter[nodeId];
		const statusChanged = prev?.status !== next?.status;
		const scopeChanged = !sameStringList(prev?.scopeConditions, next?.scopeConditions);
		const conflictChanged = !sameStringList(prev?.conflictWith, next?.conflictWith);
		if (statusChanged || scopeChanged || conflictChanged) {
			epistemicChanges.push({
				nodeId,
				...(prev ? { beforeStatus: prev.status } : {}),
				...(next ? { afterStatus: next.status } : {}),
				...(prev?.scopeConditions ? { beforeScopeConditions: prev.scopeConditions } : {}),
				...(next?.scopeConditions ? { afterScopeConditions: next.scopeConditions } : {}),
				...(next ? { record: next } : {}),
			});
		}
	}

	const mutationsInWindow = mutations.filter((m) => {
		const t = Date.parse(m.at);
		return Number.isFinite(t) && t > startMs && t <= endMs;
	});

	return {
		fromMs: startMs,
		toMs: endMs,
		before,
		after,
		addedNodes,
		removedNodes,
		addedChains,
		removedChains,
		epistemicChanges,
		mutations: mutationsInWindow,
	};
}
