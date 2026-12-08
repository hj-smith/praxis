/**
 * Structured lesson memory contracts (L1 state board + L2 per-station frozen summaries).
 * Pure types only — safe for server, browser, and tests.
 */
import type { PlanNodeStatus } from "./plan.ts";

export type MisconceptionStatus = "open" | "recheck" | "resolved";

export interface LessonMisconception {
	/** Stable short id (e.g. "m1" or semantic slug). */
	id: string;
	/** Associated plan node id, if applicable. */
	nodeId?: string;
	/** Concise description of the misconception. */
	summary: string;
	/** Verbatim quote or concrete evidence from the learner. */
	learnerQuote: string;
	/** When it first appeared (ISO timestamp or turn/station marker). */
	appearedAt: string;
	/** open = unresolved; recheck = just addressed, awaiting verification; resolved = verified independently. */
	status: MisconceptionStatus;
	statusBeforeResolve?: Exclude<MisconceptionStatus, "resolved">;
	/** Brief note on how it was corrected or verified. */
	resolutionNote?: string;
	/** True when deterministically seeded from an incorrect quiz answer before model curation. */
	derived?: boolean;
	updatedAt: string;
}

export interface LessonPromise {
	id: string;
	/** Commitment made by the tutor for later in the lesson (e.g. "revisit when covering duration"). */
	text: string;
	/** Optional target plan node where the promise should be fulfilled. */
	targetNodeId?: string;
	status: "open" | "fulfilled";
	createdAt: string;
	fulfilledAt?: string;
}

export interface LessonAnchor {
	id: string;
	kind?: "analogy";
	/** Short title of the shared analogy, symbol convention, or mental anchor. */
	label: string;
	/** One-sentence definition of the agreed framing so model switches keep terminology consistent. */
	detail: string;
	nodeId?: string;
	updatedAt: string;
}

export interface LessonStationSummary {
	/** Plan node id — immutable once frozen (never re-summarized in chained compaction). */
	nodeId: string;
	/** Plan node title at freeze time. */
	title: string;
	/** What was taught/covered in this station. */
	covered: string;
	/** Where the learner got stuck or hesitated, if any. */
	stuckPoint?: string;
	/** How the confusion was unlocked / what analogy or reasoning clicked. */
	breakthrough?: string;
	frozenAt: string;
	throughMessageId?: string;
	model?: string;
}

/** Persisted structured lesson memory stored on ChatRecord.memory. */
export interface LessonMemory {
	version: 1;
	updatedAt: string;
	misconceptions: LessonMisconception[];
	openPromises: LessonPromise[];
	sharedAnchors: LessonAnchor[];
	stationSummaries: LessonStationSummary[];
	pendingChecks?: LessonPendingCheck[];
	trash?: Array<LessonMemoryTrashEntry & { item: LessonMemoryItem }>;
}

export interface LessonMemoryPatch {
	misconceptions?: Array<{
		id?: string;
		nodeId?: string;
		summary: string;
		learnerQuote?: string;
		appearedAt?: string;
		status: MisconceptionStatus;
		resolutionNote?: string;
	}>;
	openPromises?: Array<{
		id?: string;
		text: string;
		targetNodeId?: string;
		status?: "open" | "fulfilled";
	}>;
	sharedAnchors?: Array<{
		id?: string;
		label: string;
		detail: string;
		nodeId?: string;
	}>;
}

export interface LessonPendingCheck {
	toolCallId: string;
	toolName: string;
	nodeId?: string;
	question: string;
	status: "open" | "dismissed";
}

export interface LessonStationProgress {
	current: { id: string; title: string; index: number } | null;
	visitedCount: number;
	totalCount: number;
	nodes: Array<{ id: string; title: string; status: PlanNodeStatus }>;
}

export type LessonMemoryKind = "misconception" | "commitment" | "anchor" | "pendingQuestion" | "analogy" | "stationSummary";
export type LessonMemoryItem = LessonMisconception | LessonPromise | LessonAnchor | LessonPendingCheck | LessonStationSummary;

export interface LessonMemoryEdit {
	action: "create" | "update" | "delete" | "restore" | "resolve";
	kind: LessonMemoryKind;
	id?: string;
	fields?: Record<string, string>;
}

export interface LessonMemoryTrashEntry {
	kind: LessonMemoryKind;
	id: string;
	deletedAt: string;
	label: string;
}

/** View shared by the desktop and mobile memory panels. */
export interface LessonMemoryView {
	updatedAt: string | null;
	station: LessonStationProgress | null;
	misconceptions: LessonMisconception[];
	pendingChecks: LessonPendingCheck[];
	openPromises: LessonPromise[];
	sharedAnchors: LessonAnchor[];
	stationSummaries: LessonStationSummary[];
	trash: LessonMemoryTrashEntry[];
}

/** Tool name for model-maintained L1 state board updates. */
export const LESSON_MEMORY_TOOL = "update_lesson_memory";

/** Header prefix for injected L1+L2 lesson memory handoff blocks. */
export const LESSON_MEMORY_HEADER =
	"[LESSON MEMORY — L1 STATE BOARD & L2 STATION SUMMARIES] This structured memory tracks the learner's current station, misconception ledger, open checks, tutor commitments, shared analogies, and immutable station summaries. Treat it as authoritative continuity across model switches and session rebuilds.";
