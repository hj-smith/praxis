import type { InboxItem, InboxOrganization, InboxOrganizationErrors, InboxCluster } from "./capture.ts";
import type { RecallResult } from "./recall.ts";
import { clusterVersion } from "./learning-card.ts";

export function normalizedShareUrl(value: string) {
	try { const url = new URL(value); url.hash = "";
		for (const key of [...url.searchParams.keys()]) if (/^(utm_|fbclid$|gclid$)/i.test(key)) url.searchParams.delete(key);
		url.searchParams.sort(); url.pathname = url.pathname.replace(/\/+$/, "") || "/"; return url.href;
	} catch { return value.trim(); }
}
export const normalizedInboxText = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
function cosine(a: number[], b: number[]) {
	if (!a.length || a.length !== b.length || [...a, ...b].some(x => !Number.isFinite(x))) return 0;
	let dot = 0, aa = 0, bb = 0; for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; aa += a[i]! ** 2; bb += b[i]! ** 2; }
	return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}
export interface OrganizeDependencies {
	embed?: (texts: string[]) => Promise<number[][]>;
	recall?: (query: string) => Promise<RecallResult[]>;
	nodeNames?: ReadonlyMap<string, string>;
	batchSize?: number;
}
function organizerErrorReason(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const cause = error.cause;
	// Node fetch reports connection failures in the cause of its "fetch failed" error.
	return cause instanceof Error && cause.message ? `${error.message}（${cause.message}）` : error.message;
}

/** No model-generated prose is required. Rules establish identity; graph recall
 * and cosine similarity join topics. Original captures always remain intact. */
export async function organizeCapturedItems(items: InboxItem[], previous: InboxOrganization, deps: OrganizeDependencies) {
	const sorted = items.filter(item => !item.status || item.status === "open").sort((a, b) => a.created_at.localeCompare(b.created_at) || a.inbox_id.localeCompare(b.inbox_id));
	const byId = new Map(sorted.map(item => [item.inbox_id, item])), parent = new Map(sorted.map(item => [item.inbox_id, item.inbox_id]));
	const find = (id: string): string => { let root = id; while (parent.get(root) !== root) root = parent.get(root)!; while (parent.get(id) !== id) { const next = parent.get(id)!; parent.set(id, root); id = next; } return root; };
	const join = (a: string, b: string) => { a = find(a); b = find(b); if (a !== b) parent.set(b, a); };
	const identity = new Map<string, string>(), duplicates = new Map<string, string>();
	for (const item of sorted) {
		const text = normalizedInboxText(item.text), keys = [item.url ? `url:${normalizedShareUrl(item.url)}` : "", item.attachment ? `sha:${item.attachment.sha256}` : "", text ? `text:${text}` : ""].filter(Boolean);
		for (const key of keys) { const existing = identity.get(key); if (existing) join(existing, item.inbox_id); else identity.set(key, item.inbox_id); }
	}
	for (const item of sorted) if (find(item.inbox_id) !== item.inbox_id) duplicates.set(item.inbox_id, find(item.inbox_id));
	const canonical = sorted.filter(item => !duplicates.has(item.inbox_id));
	const selected = canonical.filter(item => !item.processed_at).slice(0, deps.batchSize ?? 100);
	const vectors = Object.fromEntries(Object.entries(previous.vectors ?? {}).filter(([id]) => byId.has(id)));
	const links = Object.fromEntries(Object.entries(previous.links ?? {}).filter(([id]) => byId.has(id)));
	const errors: InboxOrganizationErrors = {};
	const recallFailures = new Set<string>();
	const recallReasons = new Set<string>();
	if (deps.embed && selected.length) {
		try {
			const added = await deps.embed(selected.map(item => [item.title, item.text, item.context].filter(Boolean).join("\n").slice(0, 3000)));
			selected.forEach((item, i) => { if (added[i]?.length) vectors[item.inbox_id] = added[i]!; });
		} catch (error) { errors.embed = organizerErrorReason(error); }
	}
	for (const item of selected) {
		try {
			const query = [item.title, item.text, item.context].filter(Boolean).join(" ").slice(0, 1500);
			links[item.inbox_id] = query && deps.recall ? (await deps.recall(query)).filter(result => result.kind === "proposition" && result.score > 0).slice(0, 3).map(result => result.id) : [];
		} catch (error) {
			recallFailures.add(item.inbox_id);
			recallReasons.add(organizerErrorReason(error));
		}
	}
	if (recallReasons.size) errors.recall = [...recallReasons].join("\n");
	for (const cluster of previous.clusters) { const ids = cluster.item_ids.filter(id => byId.has(id)); for (const id of ids.slice(1)) join(ids[0]!, id); }
	const nodeOwner = new Map<string, string>();
	for (const item of canonical) for (const node of links[item.inbox_id] ?? []) { const other = nodeOwner.get(node); if (other) join(other, item.inbox_id); else nodeOwner.set(node, item.inbox_id); }
	const candidates = canonical.filter(item => vectors[item.inbox_id]).slice(-500);
	for (const item of selected) if (vectors[item.inbox_id]) for (const other of candidates) if (cosine(vectors[item.inbox_id]!, vectors[other.inbox_id]!) >= 0.86) join(other.inbox_id, item.inbox_id);
	const groups = new Map<string, InboxItem[]>();
	for (const item of sorted) { const root = find(item.inbox_id); const group = groups.get(root) ?? []; group.push(item); groups.set(root, group); }
	const clusters: InboxCluster[] = [];
	const previousByItem = new Map(previous.clusters.flatMap(cluster => cluster.item_ids.map(id => [id, cluster.cluster_id] as const)));
	for (const group of groups.values()) {
		const ids = new Set(group.map(item => item.inbox_id));
		const existing = [...ids].flatMap(id => previousByItem.get(id) ? [previousByItem.get(id)!] : []).sort()[0];
		const linked = [...new Set(group.flatMap(item => links[item.inbox_id] ?? []))];
		const names = linked.flatMap(id => deps.nodeNames?.get(id) ? [deps.nodeNames.get(id)!] : []);
		const first = group.find(item => item.title || item.text) ?? group[0]!;
		const summary = [names.slice(0, 2).join(" / "), (first.title || first.text || first.kind).replace(/\s+/g, " ")].filter(Boolean).join(": ").slice(0, 300);
		clusters.push({ cluster_id: existing ?? `inbox-${group[0]!.inbox_id}`, status: "open", summary,
			item_ids: [...ids], item_count: group.length, unique_count: group.filter(item => !duplicates.has(item.inbox_id)).length,
			sources: [...new Set(group.flatMap(item => [...(item.source === "capture" ? ["note" as const] : ["share" as const]), ...(item.url ? ["url" as const] : []), ...(item.attachment ? ["file" as const] : [])]))],
			latest_at: group.at(-1)!.created_at, linked_node_ids: linked, relevance: linked.length });
	}
	const processed = new Set(selected.filter(item => !recallFailures.has(item.inbox_id) && (!deps.embed || vectors[item.inbox_id]?.length)).map(item => item.inbox_id));
	for (const cluster of clusters) cluster.version = clusterVersion(cluster, sorted);
	for (const item of sorted) if (item.processed_at || (duplicates.has(item.inbox_id) && (processed.has(duplicates.get(item.inbox_id)!) || byId.get(duplicates.get(item.inbox_id)!)?.processed_at))) processed.add(item.inbox_id);
	const organization: InboxOrganization = { ...previous, clusters, vectors, links };
	delete organization.errors;
	if (Object.keys(errors).length) organization.errors = errors;
	return { organization, processed, duplicates };
}
