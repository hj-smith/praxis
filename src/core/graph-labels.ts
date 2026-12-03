import { graphBoxesOverlap, type GraphBox } from "./graph-spatial.ts";

export interface GraphLabel<T> { value: T; priority: number; box: GraphBox }
export const GRAPH_LABEL_BUDGET = { desktop: 60, mobile: 20 };

/** Inputs arrive in priority order, with selected titles first. */
export function placeGraphLabels<T>(labels: Iterable<GraphLabel<T>>, ordinaryLimit: number): T[] {
	const accepted: T[] = [];
	const occupied = new Map<string, GraphBox[]>();
	let ordinary = 0;
	const cells = (box: GraphBox) => {
		const keys: string[] = [];
		for (let y = Math.floor(box.minY / 48); y <= Math.floor(box.maxY / 48); y++) {
			for (let x = Math.floor(box.minX / 48); x <= Math.floor(box.maxX / 48); x++) keys.push(`${x}:${y}`);
		}
		return keys;
	};
	for (const { value, priority, box } of labels) {
		if (priority === 0 && ordinary >= ordinaryLimit) break;
		const keys = cells(box);
		if (priority < 3 && keys.some((key) => occupied.get(key)?.some((other) => graphBoxesOverlap(box, other)))) continue;
		for (const key of keys) {
			const items = occupied.get(key);
			if (items) items.push(box);
			else occupied.set(key, [box]);
		}
		accepted.push(value);
		if (priority === 0) ordinary++;
	}
	return accepted;
}
