import { z } from "zod";
import type { CardSummary } from "./learning-card.ts";

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_CAPTURE_BODY_BYTES = 15 * 1024 * 1024;
export const captureSchema = z.object({
	kind: z.enum(["question", "confusion", "resource", "goal", "language_gap"]),
	text: z.string().default(""),
	context: z.string().optional(),
	url: z.url().refine(value => /^https?:\/\//i.test(value), "Only HTTP(S) URLs are supported").optional(),
	title: z.string().default(""),
	event_id: z.string().min(1).max(256).optional(),
	attachment: z.object({
		filename: z.string().min(1).max(512),
		mime: z.string().max(150),
		base64: z.string().max(4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3)),
	}).optional(),
}).refine(value => value.text.trim() || value.title.trim() || value.url || value.attachment, "Supply text, a title, a URL, or an attachment");
export const teachingFlagSchema = z.object({
	prop_ids: z.array(z.string().min(1).max(256)).min(1),
	evidence: z.string().trim().min(1),
	severity: z.enum(["low", "medium", "high"]),
	event_id: z.string().min(1).max(256).optional(),
});
export type CaptureInput = z.infer<typeof captureSchema>;
export type TeachingFlagInput = z.infer<typeof teachingFlagSchema>;
export interface AttachmentMetadata {
	original_filename: string; filename: string; mime: string; size: number; sha256: string;
}
export interface InboxItem extends Omit<CaptureInput, "attachment"> {
	processed_at?: string; cluster_id?: string; duplicate_of?: string;
	status?: "open" | "resolved"; inbox_id: string; created_at: string; source: "share" | "capture";
	fetch_status?: "pending"; attachment?: AttachmentMetadata;
}
export interface TeachingTicket extends TeachingFlagInput { ticket_id: string; created_at: string; status?: "open" | "resolved" | "expired"; resolved_prop_ids?: string[] }
export interface InboxCluster {
	version?: string;
	cluster_id: string; status: "open" | "resolved"; summary: string;
	item_ids: string[]; item_count: number; unique_count: number;
	sources: Array<"note" | "share" | "url" | "file">;
	latest_at: string; linked_node_ids: string[]; relevance?: number;
}
export interface InboxOrganizationErrors { embed?: string; recall?: string }
export interface InboxOrganization {
	clusters: InboxCluster[]; summary_usage?: { day: string; calls: number };
	vectors?: Record<string, number[]>; links?: Record<string, string[]>;
	errors?: InboxOrganizationErrors;
}
export interface TeachingPriorities { inbox: InboxItem[]; needsTeaching: TeachingTicket[]; clusters?: InboxCluster[]; card_summaries?: Record<string, CardSummary> }
