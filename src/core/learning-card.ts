import { createHash } from "node:crypto";
import { z } from "zod";
import type { InboxCluster, InboxItem } from "./capture.ts";

const id = z.string().min(1).max(256);
const text = z.string().trim().min(1).max(1200);
export const claimSchema = z.object({
	text,
	evidence: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("capture"), item_ids: z.array(id).min(1).max(20) }),
		z.object({ kind: z.literal("source"), source_ids: z.array(id).min(1).max(5) }),
		z.object({ kind: z.literal("model_background"), confidence: z.literal("low") }),
	]),
});
const interpretationFields = z.object({
	what_it_says: z.array(claimSchema).min(1).max(8),
	key_concepts: z.array(claimSchema).min(1).max(10),
	background_context: z.array(claimSchema).min(1).max(8),
	web_research: z.array(claimSchema).max(10),
	common_misconceptions: z.array(claimSchema).min(1).max(8),
	self_test: z.array(z.object({ question: claimSchema, answer_points: z.array(claimSchema).min(1).max(5) })),
});
export const interpretationSchema = interpretationFields.extend({ source_note: z.string().optional() });
export const sourceSchema = z.object({
	source_id: id, url: z.url().regex(/^https?:\/\//i), title: z.string().max(500),
	fetched_at: z.iso.datetime(), excerpt: z.string().min(1),
	retrieval: z.enum(["model_citation", "page_fetch"]).optional(),
});
const metadata = {
	cluster_id: id, cluster_version: z.string().regex(/^[a-f0-9]{64}$/),
	linked_node_ids: z.array(id), created_at: z.iso.datetime(), errors: z.array(z.string()).optional(),
};
export const learningCardSchema = z.discriminatedUnion("status", [
	z.object({ ...metadata, status: z.literal("pending"), reason: z.enum(["model_unavailable", "daily_cap", "generation_failed"]), sources: z.array(sourceSchema).max(5) }),
	z.object({ ...metadata, status: z.literal("ready"), sources: z.array(sourceSchema).max(5), interpretation: interpretationSchema }),
]);
export type LearningCard = z.infer<typeof learningCardSchema>;
export type CardSource = z.infer<typeof sourceSchema>;
export interface ResearchPage { url: string; title: string; text: string; links: string[]; fetched_at: string; retrieval?: "model_citation" | "page_fetch" }
export interface CardSummary { status: "pending" | "ready"; cluster_version: string; summary?: string; reason?: string; errors?: string[] }
export function clusterVersion(cluster: InboxCluster, items: InboxItem[]) {
	const captures = items.filter(item => cluster.item_ids.includes(item.inbox_id)).map(item => ({
		id: item.inbox_id, kind: item.kind, title: item.title, text: item.text, context: item.context ?? "", url: item.url ?? "", attachment: item.attachment?.sha256 ?? "",
	})).sort((a, b) => a.id.localeCompare(b.id));
	return createHash("sha256").update(JSON.stringify({ captures, nodes: [...cluster.linked_node_ids].sort() })).digest("hex");
}
function normalizeExcerpt(value: string): string {
	return value.normalize("NFC")
		.replace(/[\uFF01-\uFF5E]/gu, character => String.fromCharCode(character.charCodeAt(0) - 0xfee0))
		.replace(/[\s\p{P}]/gu, "");
}

/** References are server-owned. The model cannot invent a fetch or its metadata. */
export function validateInterpretation(raw: unknown, items: InboxItem[], sources: CardSource[], pages: ResearchPage[]): z.infer<typeof interpretationSchema> {
	const result = interpretationFields.parse(raw);
	const itemIds = new Set(items.map(item => item.inbox_id)), sourceIds = new Set(sources.map(source => source.source_id));
	const check = (claim: z.infer<typeof claimSchema>) => {
		if (claim.evidence.kind === "capture" && claim.evidence.item_ids.some(id => !itemIds.has(id))) throw new Error("Unknown capture citation");
		if (claim.evidence.kind === "source" && claim.evidence.source_ids.some(id => !sourceIds.has(id))) throw new Error("Unknown fetched citation");
	};
	for (const claim of result.what_it_says) { check(claim); if (claim.evidence.kind !== "capture") throw new Error("Summary must cite captures"); }
	const claims = [...result.key_concepts, ...result.background_context, ...result.web_research, ...result.common_misconceptions,
		...result.self_test.flatMap(test => [test.question, ...test.answer_points])];
	for (const claim of claims) check(claim);
	if (result.web_research.some(claim => claim.evidence.kind !== "source")) throw new Error("Web research must cite fetched sources");

	const pageText = pages.map(page => ({ url: page.url, text: normalizeExcerpt(page.text) }));
	const verified = sources.filter(source => {
		const excerpt = normalizeExcerpt(source.excerpt);
		return excerpt && pageText.some(page => page.url === source.url && page.text.includes(excerpt));
	});
	const omitted = sources.length - verified.length;
	if (!omitted) return result;

	const verifiedIds = new Set(verified.map(source => source.source_id));
	for (const claim of claims) {
		if (claim.evidence.kind !== "source") continue;
		const source_ids = claim.evidence.source_ids.filter(id => verifiedIds.has(id));
		claim.evidence = source_ids.length ? { kind: "source", source_ids } : { kind: "model_background", confidence: "low" };
	}
	// The caller stores this same array alongside the validated interpretation.
	sources.splice(0, sources.length, ...verified);
	return { ...result, source_note: `有 ${omitted} 条出处未在原文找到，已略去` };
}
export function cardSummary(card: LearningCard): CardSummary {
	const metadata = { cluster_version: card.cluster_version, ...(card.errors?.length ? { errors: card.errors } : {}) };
	return card.status === "ready" ? { ...metadata, status: "ready", summary: card.interpretation.what_it_says.map(claim => claim.text).join(" ").slice(0, 250) }
		: { ...metadata, status: "pending", reason: card.reason };
}
/** Explicit projection drops answer fields even from serialized MCP text. */
export function publicCard(card: LearningCard, answers = false) {
	if (answers || card.status !== "ready") return card;
	return { ...card, interpretation: { ...card.interpretation, self_test: card.interpretation.self_test.map(test => ({ question: test.question })) } };
}
export const learningCardQuery = z.object({ cluster_id: id.optional(), node_id: id.optional() }).refine(value => Boolean(value.cluster_id) !== Boolean(value.node_id), "Supply exactly one cluster_id or node_id");
