import type { GraphChain, GraphNode } from "./contracts.ts";
import type { BrainAnatomy } from "./graph-brain-anatomy.ts";
import { buildBrainGeometry, type BrainGeometry } from "./graph-brain-kernel.ts";
import { graphElevations } from "./graph-terrain-kernel.ts";

export type SpaceShape = "flat" | "mountain" | "stars" | "brain";
export type SpaceInk = "stage" | "memory" | "growth" | "source";
export type SpacePosition = { x: number; y: number };
type PositionedNode = Pick<GraphNode, "id" | "name" | "createdAt"> & {
	point: SpacePosition;
	plate?: string;
	continent?: string;
	sourceId?: string;
};
export type SpaceRegion = { id: string; name: string; members: readonly string[]; kind: "plate" | "continent" };
export type SpaceChain = Pick<GraphChain, "id" | "premises" | "conclusion"> & { point?: SpacePosition };
export type SpaceBridge = { id: string; from: string; to: string };
export type SpaceInput = {
	nodes: PositionedNode[];
	chains: SpaceChain[];
	regions: SpaceRegion[];
	bridges: readonly SpaceBridge[];
};

export type SpaceEdge = {
	from: number;
	to: number;
	kind: "chain" | "junction" | "bridge" | "bundle";
	id: string;
	strength: number;
};
export type SpaceGeometry = {
	positions: Float32Array;
	parents: Float32Array;
	importance: Float32Array;
	levels: Float32Array;
	labels: { id: string; name: string; point: number; kind: "node" | SpaceRegion["kind"]; count: number; members?: number[]; domain?: number }[];
	domains: Uint16Array;
	ids: string[];
	edges: SpaceEdge[];
	width: number;
	depth: number;
	maxLevel: number;
	ridges: Float32Array;
	washes: Float32Array;
	brain: BrainGeometry;
};

export const SPACE_SPAN = 800;
export const SPACE_HEIGHT = 215;
export const TERRAIN_SIZE = 224;
const TERRAIN_MARGIN = 130;
const TERRAIN_RADIUS = 118;
export const terrainExtent = (span: number) => span + TERRAIN_MARGIN * 2;

/** Count the distinct points downstream of each point. Strongly connected
 * components are swept in reverse topological order, 1024 points per pass, so
 * a chain of n points costs n²/32 word operations and linear memory. */
export function countReachable(outgoing: readonly ReadonlySet<number>[]): Float32Array {
	const count = outgoing.length;
	const offsets = new Uint32Array(count + 1);
	for (let i = 0; i < count; i++) offsets[i + 1] = offsets[i]! + outgoing[i]!.size;
	const targets = new Uint32Array(offsets[count]!);
	for (let i = 0; i < count; i++) {
		let at = offsets[i]!;
		for (const next of outgoing[i]!) targets[at++] = next;
	}
	// Iterative Tarjan. `order` lists members by component, every component after its successors.
	const component = new Int32Array(count).fill(-1);
	const visited = new Uint32Array(count), low = new Uint32Array(count), cursor = offsets.slice(0, count);
	const order = new Uint32Array(count), starts: number[] = [];
	const path: number[] = [], pending: number[] = [];
	let clock = 0, placed = 0;
	for (let root = 0; root < count; root++) {
		if (visited[root]) continue;
		path.push(root); pending.push(root);
		visited[root] = low[root] = ++clock;
		while (path.length) {
			const node = path[path.length - 1]!;
			if (cursor[node]! < offsets[node + 1]!) {
				const next = targets[cursor[node]!++]!;
				if (!visited[next]) {
					visited[next] = low[next] = ++clock;
					path.push(next); pending.push(next);
				} else if (component[next]! < 0) low[node] = Math.min(low[node]!, visited[next]!);
				continue;
			}
			path.pop();
			if (path.length) low[path[path.length - 1]!] = Math.min(low[path[path.length - 1]!]!, low[node]!);
			if (low[node] !== visited[node]) continue;
			const id = starts.length;
			starts.push(placed);
			let member: number;
			do {
				member = pending.pop()!;
				component[member] = id;
				order[placed++] = member;
			} while (member !== node);
		}
	}
	const components = starts.length;
	starts.push(count);
	const words = 32;
	const reached = new Uint32Array(components * words), totals = new Uint32Array(components);
	for (let base = 0; base < count; base += words * 32) {
		const limit = Math.min(count, base + words * 32);
		// Components finished before this block can only reach earlier points.
		for (let id = component[order[base]!]!; id < components; id++) {
			const row = id * words, first = starts[id]!, last = starts[id + 1]!;
			reached.fill(0, row, row + words);
			for (let at = Math.max(first, base); at < Math.min(last, limit); at++) reached[row + ((at - base) >>> 5)]! |= 1 << ((at - base) & 31);
			for (let at = first; at < last; at++) {
				const node = order[at]!;
				for (let edge = offsets[node]!; edge < offsets[node + 1]!; edge++) {
					const next = component[targets[edge]!]!;
					if (next === id || starts[next + 1]! <= base) continue;
					for (let word = 0, from = next * words; word < words; word++) reached[row + word]! |= reached[from + word]!;
				}
			}
			let total = 0;
			for (let word = row; word < row + words; word++) {
				let bits = reached[word]!;
				bits -= (bits >>> 1) & 0x55555555;
				bits = (bits & 0x33333333) + ((bits >>> 2) & 0x33333333);
				total += Math.imul((bits + (bits >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
			}
			totals[id]! += total;
		}
	}
	return Float32Array.from(component, (id) => totals[id]! - 1);
}

export function buildSpaceGeometry(input: SpaceInput, anatomy: BrainAnatomy): SpaceGeometry {
	const { nodes, chains, regions, bridges } = input;
	let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
	for (const { point } of nodes) {
		left = Math.min(left, point.x); right = Math.max(right, point.x);
		top = Math.min(top, point.y); bottom = Math.max(bottom, point.y);
	}
	if (!nodes.length) left = right = top = bottom = 0;
	const scale = SPACE_SPAN / Math.max(right - left, bottom - top, 1);
	const width = Math.max(20, (right - left) * scale), depth = Math.max(20, (bottom - top) * scale);
	const ids = nodes.map(({ id }) => id);
	const nodeIndex = new Map(ids.map((id, i) => [id, i]));
	const validChains = chains.filter(({ premises, conclusion }) =>
		premises.length && nodeIndex.has(conclusion) && premises.every((id) => nodeIndex.has(id)));
	const elevations = graphElevations(nodes, validChains.flatMap(({ premises, conclusion }) => premises.map((from) => ({ from, to: conclusion }))));
	const positions: number[] = [], levels: number[] = [], parents: number[] = [];
	const labels: SpaceGeometry["labels"] = [];
	let maxLevel = 0;
	const world = (point: SpacePosition, y: number) => [(point.x - (left + right) / 2) * scale, y, (point.y - (top + bottom) / 2) * scale];
	for (const node of nodes) {
		const { level, elevation } = elevations.get(node.id)!;
		maxLevel = Math.max(maxLevel, level);
		labels.push({ id: node.id, name: node.name, point: labels.length, kind: "node", count: 0 });
		const p = world(node.point, elevation * SPACE_HEIGHT);
		positions.push(...p);
		parents.push(...p);
		levels.push(level);
	}

	const outgoing = nodes.map(() => new Set<number>());
	const birthParent = new Map<number, number>();
	const edges: SpaceEdge[] = [];
	const plateByMember = new Map<number, string>();
	const regionIndex = new Map<string, number>();
	const continentRank = new Map(
		regions.filter(({ kind }) => kind === "continent")
			.sort((a, b) => b.members.length - a.members.length || a.id.localeCompare(b.id))
			.map((region, index) => [region.id, index] as const),
	);
	const domains = new Uint16Array(nodes.length);
	const assignedDomain = new Uint8Array(nodes.length);
	for (const region of regions) {
		const members = region.members.flatMap((id) => nodeIndex.has(id) ? [nodeIndex.get(id)!] : []);
		if (!members.length) continue;
		const point = positions.length / 3;
		const center = [0, 0, 0];
		for (const index of members) {
			for (let axis = 0; axis < 3; axis++) center[axis]! += positions[index * 3 + axis]! / members.length;
			if (region.kind === "plate" && nodes[index]!.plate === region.id) plateByMember.set(index, region.id);
		}
		positions.push(...center); parents.push(...center); levels.push(0);
		ids.push(region.id);
		regionIndex.set(region.id, point);
		const domain = region.kind === "continent" ? continentRank.get(region.id) : undefined;
		if (domain !== undefined) {
			for (const index of members) {
				if (!assignedDomain[index]) {
					assignedDomain[index] = 1;
					domains[index] = domain;
				}
			}
		}
		labels.push({ id: region.id, name: region.name, point, kind: region.kind, count: members.length, members, ...(domain !== undefined ? { domain } : {}) });
	}
	const bundles = new Map<string, SpaceEdge>();
	for (const chain of validChains) {
		const conclusion = nodeIndex.get(chain.conclusion)!;
		const premises = chain.premises.map((id) => nodeIndex.get(id)!);
		for (const premise of premises) {
			outgoing[premise]!.add(conclusion);
			const current = birthParent.get(conclusion);
			if (levels[premise]! < levels[conclusion]! && (current === undefined || levels[premise]! > levels[current]!)) {
				birthParent.set(conclusion, premise);
			}
			const from = regionIndex.get(plateByMember.get(premise) ?? "");
			const to = regionIndex.get(plateByMember.get(conclusion) ?? "");
			if (from !== undefined && to !== undefined && from !== to) {
				const key = `${from}:${to}`;
				const existing = bundles.get(key);
				if (existing) existing.strength++;
				else bundles.set(key, { from, to, kind: "bundle", id: key, strength: 1 });
			}
		}
		if (premises.length === 1) {
			edges.push({ from: premises[0]!, to: conclusion, id: chain.id, kind: "chain", strength: 1 });
			continue;
		}
		const index = positions.length / 3;
		const highest = Math.max(...premises.map((i) => positions[i * 3 + 1]!));
		const height = (highest + positions[conclusion * 3 + 1]!) * 0.5;
		const p = chain.point ? world(chain.point, height) : [
			(premises.reduce((sum, i) => sum + positions[i * 3]!, 0) / premises.length + positions[conclusion * 3]!) * 0.5,
			height,
			(premises.reduce((sum, i) => sum + positions[i * 3 + 2]!, 0) / premises.length + positions[conclusion * 3 + 2]!) * 0.5,
		];
		ids.push(chain.id); positions.push(...p); parents.push(...p); levels.push(levels[conclusion]!);
		for (const from of premises) edges.push({ from, to: index, id: chain.id, kind: "junction", strength: 1 });
		edges.push({ from: index, to: conclusion, id: chain.id, kind: "chain", strength: 1 });
	}
	for (const [node, parent] of birthParent) {
		for (let axis = 0; axis < 3; axis++) parents[node * 3 + axis] = positions[parent * 3 + axis]!;
	}
	for (const { id, from, to } of bridges) {
		if (nodeIndex.has(from) && nodeIndex.has(to)) edges.push({ from: nodeIndex.get(from)!, to: nodeIndex.get(to)!, id, kind: "bridge", strength: 1 });
	}
	edges.push(...bundles.values());
	const importance = countReachable(outgoing);
	const rows = 38, columns = 170;
	const ridges = new Float32Array(rows * (columns - 1) * 6);
	const washes = new Float32Array(rows * (columns - 1) * 18);
	for (let row = 0; row < rows; row++) {
		const z = (row / (rows - 1) - 0.5) * terrainExtent(depth);
		for (let column = 1; column < columns; column++) {
			const a = ((column - 1) / (columns - 1) - 0.5) * terrainExtent(width);
			const b = (column / (columns - 1) - 0.5) * terrainExtent(width);
			const i = row * (columns - 1) + column - 1;
			ridges.set([a, 1, z, b, 1, z], i * 6);
			washes.set([a, 0, z, a, 1, z, b, 0, z, a, 1, z, b, 1, z, b, 0, z], i * 18);
		}
	}
	const brain = buildBrainGeometry(input, { ids, labels, edges }, birthParent, anatomy);
	// Keep top-level domains strictly aligned with brain continent isolation (including plate-inherited / ungrouped nodes).
	domains.set(brain.domains);
	return { positions: Float32Array.from(positions), parents: Float32Array.from(parents), brain,
		levels: Float32Array.from(levels), importance, ids, edges, labels, domains, width, depth, maxLevel, ridges, washes };
}

export type TerrainInput = {
	geometry: SpaceGeometry;
	active: readonly string[];
	chains: SpaceChain[];
	learning: Float32Array;
	due: Float32Array;
};

/** Fixed grid and compact radial splats. Pixels outside all neighborhoods stay paper. */
export function buildSpaceTerrain({ geometry, active, chains, learning, due }: TerrainInput) {
	const activeNodes = active.map((id) => ({ id }));
	const levels = graphElevations(activeNodes, chains.flatMap(({ premises, conclusion }) => premises.map((from) => ({ from, to: conclusion }))));
	const side = TERRAIN_SIZE;
	const field = new Float32Array(side * side * 4);
	const weights = new Float32Array(side * side);
	const width = terrainExtent(geometry.width), depth = terrainExtent(geometry.depth);
	const stepX = width / (side - 1), stepY = depth / (side - 1);
	const rx = Math.ceil(TERRAIN_RADIUS / stepX), ry = Math.ceil(TERRAIN_RADIUS / stepY);
	const nodeCount = geometry.importance.length;
	for (let i = 0; i < nodeCount; i++) {
		const id = geometry.ids[i]!;
		const elevation = levels.get(id);
		if (!elevation) continue;
		const x = (geometry.positions[i * 3]! + width / 2) / stepX;
		const y = (geometry.positions[i * 3 + 2]! + depth / 2) / stepY;
		const centerX = Math.round(x), centerY = Math.round(y);
		const level = (elevation.level / Math.max(geometry.maxLevel, 1)) ** 1.20;
		const learned = learning[i]!, amber = due[i]!, secondary = geometry.domains[i] ? Math.max(0.55, learned) : 0;
		for (let iy = Math.max(0, centerY - ry); iy <= Math.min(side - 1, centerY + ry); iy++) {
			const dy = ((iy - y) * stepY / TERRAIN_RADIUS) ** 2;
			for (let ix = Math.max(0, centerX - rx); ix <= Math.min(side - 1, centerX + rx); ix++) {
				const d = ((ix - x) * stepX / TERRAIN_RADIUS) ** 2 + dy;
				if (d >= 1) continue;
				const at = iy * side + ix;
				const near = 1 - d, weight = near * near / (0.105 + d);
				weights[at]! += weight;
				field[at * 4]! += weight * level;
				const core = 1 - d * 1.80;
				if (core <= 0) continue;
				const inkWeight = core * core;
				field[at * 4 + 1] = Math.max(field[at * 4 + 1]!, inkWeight * learned);
				field[at * 4 + 2] = Math.max(field[at * 4 + 2]!, inkWeight * amber);
				field[at * 4 + 3] = Math.max(field[at * 4 + 3]!, inkWeight * secondary);
			}
		}
	}
	for (let i = 0; i < weights.length; i++) {
		const weight = weights[i]!;
		const height = weight ? (field[i * 4]! / weight) ** (1 / 1.20) : 0;
		field[i * 4] = height * Math.min(1, Math.sqrt(weight)) * 1.25;
	}
	return field;
}

export function sampleSpaceTerrain(field: Float32Array, width: number, depth: number, x: number, z: number) {
	const gx = Math.max(0, Math.min(TERRAIN_SIZE - 1, (x / width + 0.5) * (TERRAIN_SIZE - 1)));
	const gy = Math.max(0, Math.min(TERRAIN_SIZE - 1, (z / depth + 0.5) * (TERRAIN_SIZE - 1)));
	const x0 = Math.min(TERRAIN_SIZE - 2, Math.floor(gx)), y0 = Math.min(TERRAIN_SIZE - 2, Math.floor(gy));
	const offset = (y0 * TERRAIN_SIZE + x0) * 4;
	const tx = gx - x0, ty = gy - y0;
	const a = field[offset]! * (1 - tx) + field[offset + 4]! * tx;
	const b = field[offset + TERRAIN_SIZE * 4]! * (1 - tx) + field[offset + (TERRAIN_SIZE + 1) * 4]! * tx;
	return (a * (1 - ty) + b * ty) * SPACE_HEIGHT;
}

export type SpaceStageCounts = {
	lit: number;
	due: number;
	seen: number;
	frontier: number;
	fog: number;
	total: number;
	litTotal: number;
};

/** Partition active nodes into five mutually exclusive legend buckets so their sum always equals active.size. */
export function computeSpaceStageCounts(
	active: ReadonlySet<string>,
	states: ReadonlyMap<string, { stage: "fog" | "frontier" | "seen" | "lit"; dueRing?: boolean }>,
	dueIds?: ReadonlySet<string>,
): SpaceStageCounts {
	const counts: SpaceStageCounts = { lit: 0, due: 0, seen: 0, frontier: 0, fog: 0, total: active.size, litTotal: 0 };
	for (const id of active) {
		const state = states.get(id);
		const stage = state?.stage ?? "fog";
		if (stage === "lit") counts.litTotal++;
		const isDue = dueIds !== undefined ? dueIds.has(id) : Boolean(state?.dueRing);
		if (isDue) counts.due++;
		else counts[stage]++;
	}
	return counts;
}

export type SourceColorEntry = {
	id: string;
	label: string;
	count: number;
	color: string;
	hue: number;
};

export type SpaceSourcePalette = {
	colorBySource: Map<string, string>;
	legend: SourceColorEntry[];
	otherCount: number;
};

const SOURCE_PALETTE_LIGHT = [
	{ hex: "#1d5fd6", hue: 218 },
	{ hex: "#d9483b", hue: 5 },
	{ hex: "#0f8a5f", hue: 159 },
	{ hex: "#d97706", hue: 32 },
	{ hex: "#7c3aed", hue: 262 },
	{ hex: "#c02684", hue: 324 },
	{ hex: "#0284c7", hue: 200 },
	{ hex: "#658c00", hue: 77 },
	{ hex: "#b45309", hue: 26 },
	{ hex: "#4f46e5", hue: 243 },
	{ hex: "#0d9488", hue: 175 },
	{ hex: "#be123c", hue: 345 },
] as const;

const SOURCE_PALETTE_DARK = [
	{ hex: "#60a5fa", hue: 213 },
	{ hex: "#fb7185", hue: 351 },
	{ hex: "#22dd99", hue: 158 },
	{ hex: "#fbbf24", hue: 43 },
	{ hex: "#a78bfa", hue: 255 },
	{ hex: "#f472b6", hue: 330 },
	{ hex: "#38bdf8", hue: 198 },
	{ hex: "#a3e635", hue: 82 },
	{ hex: "#fb923c", hue: 27 },
	{ hex: "#818cf8", hue: 235 },
	{ hex: "#2dd4bf", hue: 173 },
	{ hex: "#f87171", hue: 0 },
] as const;

function hslToHex(hDeg: number, s: number, l: number): string {
	const h = ((hDeg % 360) + 360) % 360;
	const c = (1 - Math.abs(2 * l - 1)) * s;
	const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
	const m = l - c / 2;
	let r = 0, g = 0, b = 0;
	if (h < 60) [r, g, b] = [c, x, 0];
	else if (h < 120) [r, g, b] = [x, c, 0];
	else if (h < 180) [r, g, b] = [0, c, x];
	else if (h < 240) [r, g, b] = [0, x, c];
	else if (h < 300) [r, g, b] = [x, 0, c];
	else [r, g, b] = [c, 0, x];
	const toByte = (v: number) => Math.round(Math.max(0, Math.min(255, (v + m) * 255))).toString(16).padStart(2, "0");
	return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

/** Assign high-contrast, perceptually separated categorical colors to active sources, ordered by node count. */
export function buildSpaceSourcePalette(
	active: ReadonlySet<string>,
	sources: ReadonlyMap<string, string>,
	sourceLabels?: ReadonlyMap<string, string>,
	dark = false,
	maxLegend = 8,
): SpaceSourcePalette {
	const counts = new Map<string, number>();
	for (const nodeId of active) {
		const srcId = sources.get(nodeId);
		if (!srcId) continue;
		counts.set(srcId, (counts.get(srcId) ?? 0) + 1);
	}
	const ordered = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
	const table = dark ? SOURCE_PALETTE_DARK : SOURCE_PALETTE_LIGHT;
	const colorBySource = new Map<string, string>();
	const legend: SourceColorEntry[] = [];
	let otherCount = 0;
	for (let i = 0; i < ordered.length; i++) {
		const [id, count] = ordered[i]!;
		const swatch = table[i];
		const hue = swatch ? swatch.hue : Math.round((i * 137.508 + 19) % 360);
		const color = swatch ? swatch.hex : hslToHex(hue, dark ? 0.78 : 0.72, dark ? 0.64 : 0.42);
		colorBySource.set(id, color);
		if (i < maxLegend) {
			const rawLabel = sourceLabels?.get(id)?.trim();
			legend.push({ id, label: rawLabel || id, count, color, hue });
		} else {
			otherCount += count;
		}
	}
	return { colorBySource, legend, otherCount };
}

export type SpaceLabelSafeRect = {
	left: number;
	top: number;
	right: number;
	bottom: number;
};

export const SPACE_LABEL_SAFE_INSETS = {
	top: 112,
	bottom: 110,
	horizontal: 16,
} as const;

/** Safe canvas rectangle for 3D projected labels (clears top search/toolbars and bottom legends/hints). */
export function computeSpaceLabelSafeRect(viewportWidth: number, viewportHeight: number): SpaceLabelSafeRect {
	const left = SPACE_LABEL_SAFE_INSETS.horizontal;
	const right = Math.max(left, viewportWidth - SPACE_LABEL_SAFE_INSETS.horizontal);
	const top = Math.min(SPACE_LABEL_SAFE_INSETS.top, Math.max(0, viewportHeight * 0.34));
	const bottomInset = Math.min(SPACE_LABEL_SAFE_INSETS.bottom, Math.max(0, viewportHeight * 0.34));
	const bottom = Math.max(top, viewportHeight - bottomInset);
	return { left, top, right, bottom };
}

/** True only when the entire label bounding box stays strictly inside the safe canvas rectangle. */
export function isLabelBoxInSafeRect(
	box: { x: number; y: number; w: number; h: number },
	safe: SpaceLabelSafeRect,
): boolean {
	return (
		box.w > 0 &&
		box.h > 0 &&
		box.x >= safe.left &&
		box.y >= safe.top &&
		box.x + box.w <= safe.right &&
		box.y + box.h <= safe.bottom
	);
}

const isJunction = (id: string) => id.startsWith("arg_");

/** Pure upstream + downstream causal cone (including co-premises on traversed arg_ junctions). */
export function computeGraphSpaceLineage(
	selectedId: string,
	edges: ReadonlyArray<{ from: string; to: string }>,
): Set<string> {
	return indexGraphSpaceLineage(edges)(selectedId);
}

/** Reuse one adjacency index while the reader moves between selections. */
export function indexGraphSpaceLineage(edges: ReadonlyArray<{ from: string; to: string }>) {
	const incoming = new Map<string, string[]>();
	const outgoing = new Map<string, string[]>();
	for (const { from, to } of edges) {
		const inc = incoming.get(to);
		if (inc) inc.push(from); else incoming.set(to, [from]);
		const out = outgoing.get(from);
		if (out) out.push(to); else outgoing.set(from, [to]);
	}
	return (selectedId: string) => lineageCone(selectedId, incoming, outgoing);
}

function lineageCone(selectedId: string, incoming: ReadonlyMap<string, string[]>, outgoing: ReadonlyMap<string, string[]>) {
	const cone = new Set<string>([selectedId]);
	const upQueue = [selectedId];
	const seenUp = new Set<string>([selectedId]);
	while (upQueue.length > 0) {
		const cur = upQueue.shift()!;
		for (const prev of incoming.get(cur) ?? []) {
			cone.add(prev);
			if (!seenUp.has(prev)) {
				seenUp.add(prev);
				upQueue.push(prev);
			}
		}
	}
	const downQueue = [selectedId];
	const seenDown = new Set<string>([selectedId]);
	while (downQueue.length > 0) {
		const cur = downQueue.shift()!;
		for (const next of outgoing.get(cur) ?? []) {
			cone.add(next);
			if (isJunction(next)) {
				for (const coPremise of incoming.get(next) ?? []) cone.add(coPremise);
			}
			if (!seenDown.has(next)) {
				seenDown.add(next);
				downQueue.push(next);
			}
		}
	}
	return cone;
}
