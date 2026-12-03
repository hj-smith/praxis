export interface GraphBox { minX: number; minY: number; maxX: number; maxY: number }
export interface GraphPoint { x: number; y: number }

export function graphBoxesOverlap(a: GraphBox, b: GraphBox): boolean {
	return a.minX <= b.maxX && b.minX <= a.maxX && a.minY <= b.maxY && b.minY <= a.maxY;
}

export function graphSegmentBox(a: GraphPoint, b: GraphPoint, pad = 0): GraphBox {
	return { minX: Math.min(a.x, b.x) - pad, minY: Math.min(a.y, b.y) - pad,
		maxX: Math.max(a.x, b.x) + pad, maxY: Math.max(a.y, b.y) + pad };
}

/** Point quadtree in the canvas's projected world coordinate system. */
export function graphPointIndex<T extends GraphPoint>(points: readonly T[]) {
	interface Cell { bounds: GraphBox; points?: readonly T[]; children?: Cell[] }
	const bounds = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
	for (const point of points) {
		bounds.minX = Math.min(bounds.minX, point.x); bounds.maxX = Math.max(bounds.maxX, point.x);
		bounds.minY = Math.min(bounds.minY, point.y); bounds.maxY = Math.max(bounds.maxY, point.y);
	}
	function cell(items: readonly T[], box: GraphBox, depth: number): Cell {
		if (items.length <= 16 || depth === 24 || (box.minX === box.maxX && box.minY === box.maxY)) return { bounds: box, points: items };
		const x = (box.minX + box.maxX) / 2, y = (box.minY + box.maxY) / 2;
		const buckets: T[][] = [[], [], [], []];
		for (const item of items) buckets[Number(item.x > x) + 2 * Number(item.y > y)]!.push(item);
		const children = buckets.flatMap((bucket, i) => bucket.length ? [cell(bucket, {
			minX: i & 1 ? x : box.minX, maxX: i & 1 ? box.maxX : x,
			minY: i & 2 ? y : box.minY, maxY: i & 2 ? box.maxY : y,
		}, depth + 1)] : []);
		return { bounds: box, children };
	}
	const root = cell(points, bounds, 0);
	return (box: GraphBox, visit: (point: T) => void) => {
		const search = (branch: Cell) => {
			if (!graphBoxesOverlap(branch.bounds, box)) return;
			if (branch.children) for (const child of branch.children) search(child);
			else for (const point of branch.points!) {
				if (point.x >= box.minX && point.x <= box.maxX && point.y >= box.minY && point.y <= box.maxY) visit(point);
			}
		};
		search(root);
	};
}

/** A bounding-volume tree keeps segments crossing the viewport even when neither end is visible. */
export function graphBoxIndex<T extends GraphBox>(items: readonly T[]) {
	interface Branch { bounds: GraphBox; items?: readonly T[]; children?: [Branch, Branch] }
	function build(values: readonly T[]): Branch {
		const bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
		for (const value of values) {
			bounds.minX = Math.min(bounds.minX, value.minX); bounds.minY = Math.min(bounds.minY, value.minY);
			bounds.maxX = Math.max(bounds.maxX, value.maxX); bounds.maxY = Math.max(bounds.maxY, value.maxY);
		}
		if (values.length <= 24) return { bounds, items: values };
		const alongX = bounds.maxX - bounds.minX > bounds.maxY - bounds.minY;
		const midpoint = (value: T) => alongX ? value.minX + value.maxX : value.minY + value.maxY;
		const ordered = values.toSorted((a, b) => midpoint(a) - midpoint(b));
		const middle = ordered.length >> 1;
		return { bounds, children: [build(ordered.slice(0, middle)), build(ordered.slice(middle))] };
	}
	const root = build(items);
	return (box: GraphBox, visit: (value: T) => void) => {
		const search = (branch: Branch) => {
			if (!graphBoxesOverlap(branch.bounds, box)) return;
			if (branch.children) for (const child of branch.children) search(child);
			else for (const item of branch.items!) if (graphBoxesOverlap(item, box)) visit(item);
		};
		search(root);
	};
}
