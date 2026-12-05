/** Cheap companion protocol. Facets describe evidence; FSRS remains proposition-level. */
import { z } from "zod";
import type { ReviewEvent } from "./review.ts";

const id = z.string().min(1);
export const snapshotInput = z.object({ scope: z.enum(["all", "domain", "language"]).default("all") });
export const queueInput = z.object({
	budget_minutes: z.number().positive(), modality: z.enum(["voice", "text", "any"]),
	domain: id.optional(), lang: z.string().min(1).optional(), node_id: id.optional(),
	max_items: z.number().int().min(1), exclude_active_lessons: z.boolean().default(true),
	report_excluded: z.boolean().optional(),
});
export const recordInput = z.object({
	client: z.enum(["web", "mobile"]).optional(),
	event_id: id, queue_token: id, item_id: id, response_text: z.string(),
	asr_confidence: z.number().min(0).max(1).optional(), audio_ref: z.string().optional(),
	grade: z.enum(["again", "hard", "good", "easy"]),
	outcome: z.enum(["solved", "solvedWithHints", "movedOn", "surrendered"]),
	miss_class: z.enum(["cue", "discrimination", "execution", "careless", "structural"]).nullable(),
	rung: z.enum(["R0", "R1", "R2", "R3", "R4", "R5"]).nullable(),
	stated_confidence: z.number().min(0).max(100).optional(), latency_s: z.number().nonnegative(),
	modality: z.enum(["voice", "text"]), occurred_at: z.iso.datetime({ offset: true }),
});
export const correctionInput = recordInput.pick({ grade: true, miss_class: true }).partial();
export const packInput = z.object({
 days: z.number().int().min(1).default(2), modality: z.enum(["voice", "text", "any"]).default("any"),
 max_items: z.number().int().min(1).default(30),
});
export const syncEventInput = recordInput.omit({ queue_token: true }).extend({ pack_id: id });
export const syncInput = z.object({ events: z.array(z.unknown()).min(1) });
export type SyncEventInput = z.infer<typeof syncEventInput>;
export interface OfflinePack {
 version: 1; pack_id: string; created_at: string; valid_until: string; items: CompanionItem[];
 plan: { date: string; source: "daily_plan" | "due"; item_ids: string[] }[];
}
export interface SyncResult {
 accepted: string[]; no_interval_change: string[]; duplicates: string[];
 rejected: { event_id: string | null; reason: "invalid_event" | "unknown_pack" | "unknown_item" | "invalid_time" }[];
}
export type QueueInput = z.infer<typeof queueInput>;
export type RecordInput = z.infer<typeof recordInput>;
export interface ReviewEnvelope<T> { spoken: string; data: T }
export interface CompanionItem {
	item_id: string; prop_ids: string[]; facet: "recall" | "speak" | "listen";
	prompt_spoken: string; prompt_text: string; expected: string; rubric: string[];
	hints: { R1: string; R2: string; R3: string }; confusion_with: string[];
	due: string; retrievability: number | null; audio_url?: string; kind?: "chunk_say" | "chunk_listen" | "shadow"; audio_status?: string; record_url?: string; job_id?: string;
	/** A notebook word: read it aloud in its own language (ZX-07). */
	speak?: { text: string; lang: string };
}
export interface RecordResult { next_due: string; routing: "recall" | "confusion" | "needsTeaching"; duplicate_item?: true }
export class ReviewError extends Error {
	constructor(readonly code: "unknown_item" | "unknown_event" | "invalid_time" | "busy", readonly status: number, readonly retryable = false, message: string = code) { super(message); }
}
export interface CompanionLedgerEntry {
	pack_id?: string; synced_at?: string; superseded?: ReviewEvent[];
	event_id: string; source: "xueban"; modality: RecordInput["modality"];
	input: Omit<RecordInput, "response_text" | "audio_ref">; events: ReviewEvent[]; result: ReviewEnvelope<RecordResult>;
}
