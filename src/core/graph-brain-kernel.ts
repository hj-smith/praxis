import type { SpaceEdge, SpaceGeometry, SpaceInput } from "./graph-space-kernel.ts";

export const BRAIN_WIDTH = 720;
export const BRAIN_DEPTH = 640;
export const BRAIN_FIELD = 128;
export const BRAIN_FIBER_STEPS = 9;
const TURN = Math.PI * 2;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const X_RADIUS = 171;
const Z_RADIUS = 252;
const CENTERS = 181;
type Side = -1 | 1;
type Point = [number, number, number];
type Patch = { indices: number[]; domain: number };
type Bounds = [left: number, top: number, right: number, bottom: number];

export type BrainGeometry = {
	positions: Float32Array;
	parents: Float32Array;
	sides: Int8Array;
	domains: Uint16Array;
	lobes: Uint16Array;
	fibers: Float32Array;
};

function lobe(theta: number, side: Side) {
	return 1 + 0.041 * Math.sin(3 * theta + 0.45 * side) + 0.029 * Math.cos(5 * theta - side) + 0.024 * Math.sin(8 * theta + side);
}

function fold(x: number, z: number, side: Side) {
	return Math.sin(0.074 * x + 0.021 * z + 1.33 * Math.sin(z * 0.035 - side)) * 0.64
		+ Math.sin(-0.057 * x + 0.041 * z + 1.3 * Math.sin(x * 0.044)) * 0.36;
}

function cortex(side: Side, radius: number, theta: number, lower = false): Point {
	const outline = lobe(theta, side);
	const x = side * (CENTERS + X_RADIUS * radius * Math.cos(theta) * outline);
	const z = Z_RADIUS * radius * Math.sin(theta) * outline + 6 * Math.cos(theta) * radius;
	const dome = Math.sqrt(Math.max(0, 1 - radius * radius));
	const y = -17 - z * 0.08 + dome * (lower ? -62 : 105 + 8 * fold(x, z, side));
	return [x, y, z];
}

function atCortex(side: Side, x: number, z: number): Point {
	const u = (x * side - CENTERS) / X_RADIUS;
	const v = z / Z_RADIUS;
	const theta = Math.atan2(v, u);
	return cortex(side, Math.min(0.986, Math.hypot(u, v) / lobe(theta, side)), theta);
}

function scatter(patches: Patch[], bounds: Bounds, write: (index: number, x: number, z: number, domain: number) => void) {
	if (!patches.length) return;
	const [left, top, right, bottom] = bounds;
	if (patches.length === 1) {
		const { indices, domain } = patches[0]!;
		for (let i = 0; i < indices.length; i++) {
			const radius = 0.92 * Math.sqrt((i + 0.5) / indices.length), theta = i * GOLDEN_ANGLE;
			const x = 0.5 + Math.cos(theta) * radius * 0.5;
			const z = 0.5 + Math.sin(theta) * radius * 0.5;
			write(indices[i]!, left + (right - left) * x, top + (bottom - top) * z, domain);
		}
		return;
	}
	const total = patches.reduce((sum, patch) => sum + patch.indices.length, 0);
	let split = 1, weight = patches[0]!.indices.length;
	while (split < patches.length - 1 && weight + patches[split]!.indices.length / 2 < total / 2) weight += patches[split++]!.indices.length;
	if (right - left > bottom - top) {
		const middle = left + (right - left) * weight / total;
		scatter(patches.slice(0, split), [left, top, middle, bottom], write);
		scatter(patches.slice(split), [middle, top, right, bottom], write);
	} else {
		const middle = top + (bottom - top) * weight / total;
		scatter(patches.slice(0, split), [left, top, right, middle], write);
		scatter(patches.slice(split), [left, middle, right, bottom], write);
	}
}

/** Reserve distinct right-hand lobes for secondary disciplines, then fill both halves by plate size. */
function layoutNodes(input: SpaceInput, ids: Map<string, number>, positions: Float32Array, sides: Int8Array, domains: Uint16Array) {
	const { nodes, regions } = input;
	const continents = regions.filter(({ kind }) => kind === "continent").sort((a, b) => b.members.length - a.members.length || a.id.localeCompare(b.id));
	const discipline = new Uint16Array(nodes.length);
	const assigned = new Uint8Array(nodes.length);
	for (const [i, region] of continents.entries()) for (const id of region.members) {
		const index = ids.get(id);
		if (index === undefined || assigned[index]) continue;
		assigned[index] = 1;
		discipline[index] = i;
	}
	const plates = new Map<string, Patch>();
	for (const [i, node] of nodes.entries()) {
		const domain = discipline[i]!;
		const key = `${domain}/${node.plate ?? ""}`;
		const patch = plates.get(key) ?? { indices: [], domain };
		patch.indices.push(i);
		plates.set(key, patch);
	}
	const order = (a: number, b: number) => nodes[a]!.point.y - nodes[b]!.point.y || nodes[a]!.id.localeCompare(nodes[b]!.id);
	const patches = [...plates.values()].sort((a, b) => b.indices.length - a.indices.length);
	const rightCapacity = Math.ceil(nodes.length / 2);
	let capacity = rightCapacity;
	const left: Patch[] = [], right: Patch[] = [], lobes: Patch[] = [];
	for (const patch of patches.sort((a, b) => Number(b.domain > 0) - Number(a.domain > 0) || b.indices.length - a.indices.length)) {
		const { domain, indices } = patch;
		indices.sort(order);
		// Keep whole plates together where the right half still has adequate room.
		if (indices.length <= capacity && (domain > 0 || capacity > indices.length / 2 + Math.floor(nodes.length / 16))) {
			(domain > 0 ? lobes : right).push(patch);
			capacity -= indices.length;
		} else left.push(patch);
	}
	for (let i = 0; capacity > 0 && i < left.length; i++) {
		const patch = left[i]!;
		const count = Math.min(patch.indices.length, capacity);
		const group = { domain: patch.domain, indices: patch.indices.splice(patch.indices.length - count) };
		(patch.domain > 0 ? lobes : right).push(group);
		capacity -= count;
	}
	const place = (side: Side) => (index: number, x: number, z: number, domain: number) => {
		const u = x * Math.sqrt(1 - z * z / 2), v = z * Math.sqrt(1 - x * x / 2);
		const [px, py, pz] = cortex(side, Math.hypot(u, v), Math.atan2(v, u));
		positions.set([px, py + 4, pz], index * 3);
		sides[index] = side;
		domains[index] = domain;
	};
	scatter(left.filter(({ indices }) => indices.length), [-0.99, -0.98, 0.99, 0.98], place(-1));
	const secondary = lobes.reduce((sum, patch) => sum + patch.indices.length, 0);
	const boundary = 0.98 - (secondary ? 1.96 * Math.max(0.19, secondary / rightCapacity) : 0);
	scatter(right, [-0.99, -0.98, 0.99, boundary], place(1));
	lobes.sort((a, b) => a.domain - b.domain);
	scatter(lobes, [-0.99, right.length ? boundary + 0.045 : -0.98, 0.99, 0.98], place(1));
}

export function buildBrainGeometry(input: SpaceInput, geometry: Pick<SpaceGeometry, "ids" | "labels" | "edges">, birthParents: ReadonlyMap<number, number>): BrainGeometry {
	const { nodes } = input;
	const { ids, labels, edges } = geometry;
	const positions = new Float32Array(ids.length * 3), sides = new Int8Array(ids.length), domains = new Uint16Array(nodes.length);
	const index = new Map(nodes.map(({ id }, i) => [id, i]));
	layoutNodes(input, index, positions, sides, domains);
	const nodeCount = nodes.length;
	const center = (at: number, members: number[], anchor: number) => {
		const side = sides[anchor]! as Side;
		let x = 0, z = 0, count = 0;
		for (const m of members) if (sides[m] === side) {
			x += positions[m * 3]!; z += positions[m * 3 + 2]!; count++;
		}
		const point = atCortex(side, x / count, z / count);
		positions.set(point, at * 3);
		sides[at] = side;
	};
	for (const label of labels) if (label.members?.length) {
		const right = label.members.filter((i) => sides[i] === 1);
		const left = label.members.filter((i) => sides[i] === -1);
		const cohort = right.length > left.length ? right : left;
		center(label.point, cohort, cohort[0]!);
	}
	const byId = new Map(ids.map((id, i) => [id, i]));
	const lobes = new Uint16Array(ids.length);
	for (const label of labels) if (label.kind === "continent") lobes[label.point] = domains[label.members?.[0] ?? -1] ?? 0;
	const parents = positions.slice();
	for (const chain of input.chains) {
		const junction = byId.get(chain.id), conclusion = index.get(chain.conclusion);
		if (conclusion === undefined) continue;
		if (junction !== undefined && junction >= nodeCount) {
			center(junction, [conclusion, ...chain.premises.flatMap((id) => index.has(id) ? [index.get(id)!] : [])], conclusion);
			parents.set(positions.subarray(junction * 3, junction * 3 + 3), junction * 3);
		}
	}
	for (const [i, parent] of birthParents) parents.set(positions.subarray(parent * 3, parent * 3 + 3), i * 3);
	const fibers = new Float32Array(edges.length * (BRAIN_FIBER_STEPS + 1) * 3);
	for (const [i, { from, to, kind }] of edges.entries()) {
		const a = positions.subarray(from * 3, from * 3 + 3), b = positions.subarray(to * 3, to * 3 + 3);
		const side = sides[from]! as Side;
		const cross = sides[from] !== sides[to] || kind === "bridge";
		const offset = i * (BRAIN_FIBER_STEPS + 1) * 3;
		const bend = Math.sin((from + 1) * (to + 1)) * Math.min(39, Math.hypot(a[0]! - b[0]!, a[2]! - b[2]!) * 0.24);
		fibers.set(a, offset); fibers.set(b, offset + BRAIN_FIBER_STEPS * 3);
		for (let step = 1; step < BRAIN_FIBER_STEPS; step++) {
			const t = step / BRAIN_FIBER_STEPS, inverse = 1 - t, bow = Math.sin(t * Math.PI);
			const x = a[0]! * inverse + b[0]! * t;
			const z = a[2]! * inverse + b[2]! * t;
			const point = cross
				? [kind === "bridge" ? x * (1 - bow) : x, a[1]! * inverse + b[1]! * t - bow * (kind === "bridge" ? 52 : 46), z * (1 - bow) + (-8 + bend * 0.45) * bow]
				: atCortex(side, x + bend * bow * 0.35, z + bend * bow);
			if (!cross) point[1]! += 4 + 8 * bow;
			fibers.set(point, offset + step * 3);
		}
	}
	return { positions, parents, sides, domains, lobes, fibers };
}

/** Splat reviewed nodes into the cortex on their own side. A lone node only develops its immediate neighborhood. */
export function buildBrainCoverage(brain: BrainGeometry, lit: Uint8Array) {
	const field = new Uint8Array(BRAIN_FIELD * BRAIN_FIELD * 2);
	const radius = 11;
	for (let i = 0; i < lit.length; i++) {
		if (!lit[i]) continue;
		const x = (brain.positions[i * 3]! / BRAIN_WIDTH + 0.5) * BRAIN_FIELD;
		const z = (brain.positions[i * 3 + 2]! / BRAIN_DEPTH + 0.5) * BRAIN_FIELD;
		const channel = Number(brain.sides[i] === 1);
		for (let y = Math.max(0, Math.ceil(z - radius)); y < Math.min(BRAIN_FIELD, z + radius); y++) for (let c = Math.max(0, Math.ceil(x - radius)); c < Math.min(BRAIN_FIELD, x + radius); c++) {
			const d = ((c + 0.5 - x) ** 2 + (y + 0.5 - z) ** 2) / (radius * radius);
			if (d >= 1) continue;
			const offset = (y * BRAIN_FIELD + c) * 2 + channel;
			field[offset] = Math.round(255 - (255 - field[offset]!) * (1 - 0.74 * (1 - d) ** 2));
		}
	}
	return field;
}

/** Two folded lobes, a central commissure and an outline-only cerebellum, all in one draw. */
export function buildBrainSilhouette() {
	const positions: number[] = [], parts: number[] = [], indexes: number[] = [];
	const bands = 38, slices = 104;
	const shell = (part: number, surface: (lat: number, theta: number) => Point, mirror = false) => {
		const base = positions.length / 3;
		for (let band = 0; band <= bands; band++) for (let slice = 0; slice <= slices; slice++) {
			positions.push(...surface(Math.PI * band / bands, TURN * slice / slices));
			parts.push(part);
			if (band && slice) {
				const d = base + band * (slices + 1) + slice, c = d - 1, b = d - (slices + 1), a = b - 1;
				indexes.push(...(mirror ? [a, b, c, b, d, c] : [a, c, b, b, c, d]));
			}
		}
	};
	for (const side of [-1, 1] as const) shell(side, (lat, theta) => cortex(side, Math.sin(lat), theta, lat > Math.PI / 2), side === 1);
	shell(0, (lat, theta) => {
		const x = 110 * Math.cos(lat);
		return [x, -10 + 23 * (1 - (x / 110) ** 2) + 9 * Math.sin(lat) * Math.cos(theta), -22 + 32 * Math.sin(lat) * Math.sin(theta)];
	});
	shell(2, (lat, theta) => {
		const scale = 1 + 0.085 * Math.cos(5 * theta);
		return [112 * Math.sin(lat) * Math.cos(theta) * scale, -49 + 40 * Math.cos(lat), 262 + 69 * Math.sin(lat) * Math.sin(theta) * scale];
	}, true);
	return { positions: Float32Array.from(positions), parts: Float32Array.from(parts), indexes: Uint16Array.from(indexes) };
}

export function brainWave(edges: readonly SpaceEdge[], roots: ReadonlySet<number>, available: ReadonlySet<string>, reverse: boolean, hops: number) {
	const outgoing = new Map<number, { edge: number; end: number }[]>();
	for (const [edge, { id, from, to, kind }] of edges.entries()) {
		if (kind === "bundle" || kind === "bridge" || !available.has(id)) continue;
		const [start, end] = reverse ? [to, from] : [from, to];
		const links = outgoing.get(start) ?? [];
		links.push({ edge, end });
		outgoing.set(start, links);
	}
	const seen = new Set(roots), travel = new Map<number, number>();
	let wave = [...roots];
	for (let hop = 0; hop < hops && wave.length; hop++) {
		const next: number[] = [];
		for (const start of wave) for (const { end, edge } of outgoing.get(start) ?? []) {
			if (!seen.has(end)) travel.set(edge, hop);
			if (!seen.has(end)) { seen.add(end); next.push(end); }
		}
		wave = next;
	}
	return travel;
}
