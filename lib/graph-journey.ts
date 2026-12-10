import { nanoid } from "nanoid";
import type { SpaceInk, SpaceShape } from "../src/core/graph-space-kernel.ts";

export interface GraphRouteJourney {
	target: string;
	source?: string;
	stop: string | null;
	list: boolean;
	position: number;
	total: number;
	next?: string;
}

export interface GraphJourneyView {
	route?: GraphRouteJourney;
	query: string;
	filters: { source: string; language: string; status: string };
	folders: string[];
	terrain: boolean;
	perspective: boolean;
	space?: { shape: SpaceShape; ink: SpaceInk };
	camera: { x: number; y: number; k: number } | null;
}

const storagePrefix = "lh.graph.journey:";
const nodeParam = "fromGraphNode";
const titleParam = "fromGraphName";
const tokenParam = "graphTrip";

export function parseGraphJourney(params: Record<string, string | string[] | undefined>) {
	const id = params[nodeParam], name = params[titleParam], token = params[tokenParam];
	if (typeof id !== "string" || !id || typeof name !== "string" || !name) return null;
	if (typeof token !== "string" || !/^[\w-]+$/.test(token)) return null;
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

export function graphReturnHref({ id, token }: GraphJourney, next?: string) {
	const params = new URLSearchParams({ node: next ?? id, [tokenParam]: token });
	if (next) params.set("graphNext", "1");
	return "/?" + params;
}

export function readGraphJourneyRoute(journey: GraphJourney, storage: Pick<Storage, "getItem">) {
	return readGraphReturn(graphReturnHref(journey).slice(1), storage)?.view?.route;
}

function validRoute(value: GraphRouteJourney | undefined) {
	return typeof value?.target === "string" && (value.stop === null || typeof value.stop === "string")
		&& (value.source === undefined || typeof value.source === "string")
		&& typeof value.list === "boolean" && Number.isSafeInteger(value.position) && Number.isSafeInteger(value.total)
		&& (value.next === undefined || typeof value.next === "string");
}

export function readGraphReturn(search: string, storage: Pick<Storage, "getItem">) {
	const params = new URLSearchParams(search);
	const id = params.get("node");
	if (!id) return null;
	const token = params.get(tokenParam);
	let view: GraphJourneyView | null = null;
	if (token && /^[\w-]+$/.test(token)) {
		try {
			const value = JSON.parse(storage.getItem(storagePrefix + token) ?? "null");
			if (typeof value?.query === "string" && ["source", "language", "status"].every((key) =>
				typeof value.filters?.[key] === "string") && Array.isArray(value.folders) &&
				value.folders.every((folder: unknown) => typeof folder === "string") &&
				typeof value.terrain === "boolean" && typeof value.perspective === "boolean" &&
				(value.camera === null || (Number.isFinite(value.camera?.x) && Number.isFinite(value.camera?.y) &&
					Number.isFinite(value.camera?.k) && value.camera.k > 0))) {
				view = value;
				if (view?.route && !validRoute(view.route)) delete view.route;
				if (view?.route && params.get("graphNext") === "1" && id === view.route.next) {
					view = { ...view, route: { ...view.route, list: false, stop: id }, camera: null };
					return { id, view, focus: true as const };
				}
			}
		} catch { /* Older links and unavailable storage still select the node. */ }
	}
	return { id, view };
}
