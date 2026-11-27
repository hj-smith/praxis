import { createHash } from "node:crypto";
import { z } from "zod";
import type { InboxCluster, InboxItem } from "./capture.ts";

const id = z.string().min(1).max(256);
const text = z.string().trim().min(1).max(1200);
export const claimSchema = z.object({
	text,
	evidence: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("capture"), item_ids: z.array(id).min(1).max(20) }).strict(),
		z.object({ kind: z.literal("source"), source_ids: z.array(id).min(1).max(5) }).strict(),
		z.object({ kind: z.literal("model_background"), confidence: z.literal("low") }).strict(),
	]),
}).strict();
export const interpretationSchema = z.object({
	what_it_says: z.array(claimSchema).min(1).max(8),
	key_concepts: z.array(claimSchema).min(1).max(10),
	background_context: z.array(claimSchema).min(1).max(8),
	web_research: z.array(claimSchema).max(10),
	common_misconceptions: z.array(claimSchema).min(1).max(8),
	self_test: z.array(z.object({ question: claimSchema, answer_points: z.array(claimSchema).min(1).max(5) }).strict()).min(3).max(5),
}).strict();
export const sourceSchema = z.object({
	source_id: id, url: z.url().regex(/^https?:\/\//i), title: z.string().max(500),
	fetched_at: z.iso.datetime(), excerpt: z.string().min(1).max(300),
	retrieval: z.enum(["model_citation", "page_fetch"]).optional(),
}).strict();
const metadata = {
	cluster_id: id, cluster_version: z.string().regex(/^[a-f0-9]{64}$/),
	linked_node_ids: z.array(id), created_at: z.iso.datetime(),
};
export const learningCardSchema = z.discriminatedUnion("status", [
	z.object({ ...metadata, status: z.literal("pending"), reason: z.enum(["model_unavailable", "daily_cap", "generation_failed"]), sources: z.array(sourceSchema).max(5) }).strict(),
	z.object({ ...metadata, status: z.literal("ready"), sources: z.array(sourceSchema).max(5), interpretation: interpretationSchema }).strict(),
]);
export type LearningCard = z.infer<typeof learningCardSchema>;
export type CardSource = z.infer<typeof sourceSchema>;
export interface ResearchPage { url: string; title: string; text: string; links: string[]; fetched_at: string; retrieval?: "model_citation" | "page_fetch" }
export interface CardSummary { status: "pending" | "ready"; cluster_version: string; summary?: string; reason?: string }
export function clusterVersion(cluster: InboxCluster, items: InboxItem[]) {
	const captures = items.filter(item => cluster.item_ids.includes(item.inbox_id)).map(item => ({
		id: item.inbox_id, kind: item.kind, title: item.title, text: item.text, context: item.context ?? "", url: item.url ?? "", attachment: item.attachment?.sha256 ?? "",
	})).sort((a, b) => a.id.localeCompare(b.id));
	return createHash("sha256").update(JSON.stringify({ captures, nodes: [...cluster.linked_node_ids].sort() })).digest("hex");
}
/** References are server-owned. The model cannot invent a fetch or its metadata. */
export function validateInterpretation(raw: unknown, items: InboxItem[], sources: CardSource[], pages: ResearchPage[]) {
	const result = interpretationSchema.parse(raw);
	const itemIds = new Set(items.map(item => item.inbox_id)), sourceIds = new Set(sources.map(source => source.source_id));
	for (const source of sources) {
		if (!pages.some(page => page.url === source.url && page.text.includes(source.excerpt))) throw new Error("Unverified source excerpt");
	}
	const check = (claim: z.infer<typeof claimSchema>) => {
		if (claim.evidence.kind === "capture" && claim.evidence.item_ids.some(id => !itemIds.has(id))) throw new Error("Unknown capture citation");
		if (claim.evidence.kind === "source" && claim.evidence.source_ids.some(id => !sourceIds.has(id))) throw new Error("Unknown fetched citation");
	};
	for (const claim of result.what_it_says) { check(claim); if (claim.evidence.kind !== "capture") throw new Error("Summary must cite captures"); }
	for (const claim of [...result.key_concepts, ...result.background_context, ...result.web_research, ...result.common_misconceptions, ...result.self_test.flatMap(test => [test.question, ...test.answer_points])]) check(claim);
	if (result.web_research.some(claim => claim.evidence.kind !== "source")) throw new Error("Web research must cite fetched sources");
	return result;
}
export function cardSummary(card: LearningCard): CardSummary {
	return card.status === "ready" ? { status: "ready", cluster_version: card.cluster_version, summary: card.interpretation.what_it_says.map(claim => claim.text).join(" ").slice(0, 250) }
		: { status: "pending", cluster_version: card.cluster_version, reason: card.reason };
}
/** Explicit projection drops answer fields even from serialized MCP text. */
export function publicCard(card: LearningCard, answers = false) {
	if (answers || card.status !== "ready") return card;
	return { ...card, interpretation: { ...card.interpretation, self_test: card.interpretation.self_test.map(test => ({ question: test.question })) } };
}
export const learningCardQuery = z.object({ cluster_id: id.optional(), node_id: id.optional() }).strict().refine(value => Boolean(value.cluster_id) !== Boolean(value.node_id), "Supply exactly one cluster_id or node_id");
