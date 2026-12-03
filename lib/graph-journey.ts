import { nanoid } from "nanoid";

export interface GraphJourneyView {
	query: string;
	filters: { source: string; language: string; status: string };
	folders: string[];
	terrain: boolean;
	perspective: boolean;
	camera: { x: number; y: number; k: number } | null;
}

const storagePrefix = "lh.graph.journey:";
const nodeParam = "fromGraphNode";
const titleParam = "fromGraphName";
const tokenParam = "graphTrip";

export function parseGraphJourney(params: Record<string, string | string[] | undefined>) {
	const id = params[nodeParam], name = params[titleParam], token = params[tokenParam];
	if (typeof id !== "string" || !id || id.length > 160 || typeof name !== "string" || !name || name.length > 1000) return null;
	if (typeof token !== "string" || !/^[\w-]{1,80}$/.test(token)) return null;
	return { id, name, token };
}

export type GraphJourney = NonNullable<ReturnType<typeof parseGraphJourney>>;

export function graphChatHref(href: string, node: { id: string; name: string }, view: GraphJourneyView) {
	const token = nanoid();
	try { sessionStorage.setItem(storagePrefix + token, JSON.stringify(view)); } catch { /* Node remains in the URL. */ }
	const url = new URL(href, window.location.origin);
	url.searchParams.set(nodeParam, node.id);
	url.searchParams.set(titleParam, node.name.slice(0, 1000));
	url.searchParams.set(tokenParam, token);
	return url.pathname + url.search + url.hash;
}

export function graphReturnHref({ id, token }: GraphJourney) {
	return "/?" + new URLSearchParams({ node: id, [tokenParam]: token });
}

export function readGraphReturn(search: string, storage: Pick<Storage, "getItem">) {
	const params = new URLSearchParams(search);
	const id = params.get("node");
	if (!id) return null;
	const token = params.get(tokenParam);
	let view: GraphJourneyView | null = null;
	if (token && /^[\w-]{1,80}$/.test(token)) {
		try {
			const value = JSON.parse(storage.getItem(storagePrefix + token) ?? "null");
			if (typeof value?.query === "string" && ["source", "language", "status"].every((key) =>
				typeof value.filters?.[key] === "string") && Array.isArray(value.folders) &&
				value.folders.every((folder: unknown) => typeof folder === "string") &&
				typeof value.terrain === "boolean" && typeof value.perspective === "boolean" &&
				(value.camera === null || (Number.isFinite(value.camera?.x) && Number.isFinite(value.camera?.y) &&
					Number.isFinite(value.camera?.k) && value.camera.k > 0))) view = value;
		} catch { /* Older links and unavailable storage still select the node. */ }
	}
	return { id, view };
}
