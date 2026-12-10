import type { BrainAnatomy } from "./graph-brain-anatomy.ts";
import type { SpaceEdge, SpaceGeometry, SpaceInput } from "./graph-space-kernel.ts";

export const BRAIN_WIDTH = 450;
export const BRAIN_DEPTH = 576;
export const BRAIN_HEIGHT = 530;
export const BRAIN_FIELD = 128;
export const BRAIN_FIBER_STEPS = 9;
type Side = -1 | 1;
type Point = [number, number, number];
type Patch = { indices: number[]; domain: number };
type Sample = { point: Point; normal: Point; u: number; v: number };

export type BrainGeometry = {
	positions: Float32Array;
	parents: Float32Array;
	normals: Float32Array;
	chart: Float32Array;
	sides: Int8Array;
	domains: Uint16Array;
	lobes: Uint16Array;
	fibers: Float32Array;
};

function surfaceSamples(anatomy: BrainAnatomy, side: Side, count: number): Sample[] {
	const { faces, areas } = side === 1 ? anatomy.right : anatomy.left;
	const { positions, normals, indexes, chart } = anatomy.mesh;
	const totalArea = areas[areas.length - 1]!;
	const result: Sample[] = [];
	let slot = 0;
	for (let i = 0; i < count; i++) {
		const pick = (i + 0.5) * totalArea / count;
		while (areas[slot]! < pick) slot++;
		const index = faces[slot]! * 3;
		const a = indexes[index]!, b = indexes[index + 1]!, c = indexes[index + 2]!;
		const root = Math.sqrt((0.5 + i * 0.7548776662466927) % 1);
		const vc = root * ((0.5 + i * 0.5698402909980532) % 1), vb = root - vc, va = 1 - root;
		const interpolate = (data: Float32Array, stride: number, axis: number) => data[a * stride + axis]! * va + data[b * stride + axis]! * vb + data[c * stride + axis]! * vc;
		const point: Point = [interpolate(positions, 3, 0), interpolate(positions, 3, 1), interpolate(positions, 3, 2)];
		const normal: Point = [interpolate(normals, 3, 0), interpolate(normals, 3, 1), interpolate(normals, 3, 2)];
		result.push({ point, normal, u: interpolate(chart, 2, 0), v: interpolate(chart, 2, 1) });
	}
	return result;
}

/** Split the exterior cortex by its geodesic chart, allotting area by plate size. */
function scatter(patches: Patch[], samples: Sample[], count: number, write: (index: number, sample: Sample, domain: number) => void) {
	if (!count) return;
	if (patches.length === 1) {
		const { indices, domain } = patches[0]!;
		for (let i = 0; i < count; i++) write(indices[i]!, samples[Math.floor((i + 0.5) * samples.length / count)]!, domain);
		return;
	}
	let left = 1, weight = patches[0]!.indices.length;
	while (left < patches.length - 1 && weight + patches[left]!.indices.length / 2 < count / 2) weight += patches[left++]!.indices.length;
	let minU = 1, maxU = 0, minV = 1, maxV = 0;
	for (const { u, v } of samples) {
		minU = Math.min(minU, u); maxU = Math.max(maxU, u);
		minV = Math.min(minV, v); maxV = Math.max(maxV, v);
	}
	const axis = maxU - minU > maxV - minV ? "u" : "v";
	samples.sort((a, b) => a[axis] - b[axis]);
	const split = Math.round(samples.length * weight / count);
	scatter(patches.slice(0, left), samples.slice(0, split), weight, write);
	scatter(patches.slice(left), samples.slice(split), count - weight, write);
}

function layoutNodes(input: SpaceInput, ids: Map<string, number>, anatomy: BrainAnatomy, brain: BrainGeometry) {
	const { nodes, regions } = input;
	const { positions, normals, sides, domains, chart } = brain;
	const continents = regions.filter(({ kind }) => kind === "continent").sort((a, b) => b.members.length - a.members.length || a.id.localeCompare(b.id));
	const main = continents.findIndex((region) => region.name !== "货币金融");
	const discipline = new Uint16Array(nodes.length);
	const assigned = new Uint8Array(nodes.length);
	for (const [i, region] of continents.entries()) for (const id of region.members) {
		const index = ids.get(id);
		if (index === undefined || assigned[index]) continue;
		assigned[index] = 1;
		discipline[index] = i === main ? 0 : i + Number(main < 0 || main > i);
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
	const patches = [...plates.values()].sort((a, b) => Number(b.domain > 0) - Number(a.domain > 0) || b.indices.length - a.indices.length);
	const secondary = patches.reduce((sum, patch) => sum + (patch.domain > 0 ? patch.indices.length : 0), 0);
	const rightCount = Math.max(secondary, Math.ceil(nodes.length / 2));
	let capacity = rightCount;
	const left: Patch[] = [], right: Patch[] = [], lobes: Patch[] = [];
	for (const patch of patches) {
		const { domain, indices } = patch;
		indices.sort(order);
		if (domain || indices.length <= capacity && capacity > indices.length / 2 + Math.floor(nodes.length / 16)) {
			(domain ? lobes : right).push(patch);
			capacity -= indices.length;
		} else left.push(patch);
	}
	for (let i = 0; capacity > 0 && i < left.length; i++) {
		const patch = left[i]!;
		const take = Math.min(patch.indices.length, capacity);
		right.push({ domain: patch.domain, indices: patch.indices.splice(patch.indices.length - take) });
		capacity -= take;
	}
	const place = (side: Side) => (index: number, sample: Sample, domain: number) => {
		const { point, normal, u, v } = sample;
		for (let axis = 0; axis < 3; axis++) positions[index * 3 + axis] = point[axis]! + normal[axis]! * 2.1;
		normals.set(normal, index * 3);
		chart[index * 2] = u; chart[index * 2 + 1] = v;
		sides[index] = side;
		domains[index] = domain;
	};
	const leftCount = nodes.length - rightCount;
	scatter(left.filter(({ indices }) => indices.length), surfaceSamples(anatomy, -1, leftCount * 3), leftCount, place(-1));
	const samples = surfaceSamples(anatomy, 1, rightCount * 3);
	samples.sort((a, b) => a.u - b.u);
	const boundary = samples.length - (secondary && right.length ? Math.max(secondary * 3, Math.round(samples.length * 0.16)) : secondary * 3);
	scatter(right, samples.slice(0, Math.max(rightCount - secondary, boundary)), rightCount - secondary, place(1));
	lobes.sort((a, b) => a.domain - b.domain);
	scatter(lobes, samples.slice(boundary), secondary, place(1));
}

const CALLOSUM: Point = [0, -7, -10];

export function buildBrainGeometry(input: SpaceInput, geometry: Pick<SpaceGeometry, "ids" | "labels" | "edges">, birthParents: ReadonlyMap<number, number>, anatomy: BrainAnatomy): BrainGeometry {
	const { nodes } = input;
	const { ids, labels, edges } = geometry;
	const positions = new Float32Array(ids.length * 3), sides = new Int8Array(ids.length), domains = new Uint16Array(nodes.length);
	const chart = new Float32Array(nodes.length * 2), lobes = new Uint16Array(ids.length);
	const fibers = new Float32Array(edges.length * (BRAIN_FIBER_STEPS + 1) * 3);
	const brain = { positions, parents: new Float32Array(positions.length), normals: new Float32Array(nodes.length * 3), chart, sides, domains, lobes, fibers };
	const index = new Map(nodes.map(({ id }, i) => [id, i]));
	layoutNodes(input, index, anatomy, brain);
	const center = (at: number, members: number[], anchor: number, onSkin: boolean) => {
		const side = sides[anchor]!;
		const center: Point = [0, 0, 0];
		const cohort = members.filter((member) => sides[member] === side);
		for (const i of cohort) for (let axis = 0; axis < 3; axis++) center[axis]! += positions[i * 3 + axis]! / cohort.length;
		let nearest = anchor, distance = Infinity;
		for (const i of cohort) {
			const offset = i * 3;
			const d = (positions[offset]! - center[0]) ** 2 + (positions[offset + 1]! - center[1]) ** 2 + (positions[offset + 2]! - center[2]) ** 2;
			if (d < distance) { nearest = i; distance = d; }
		}
		positions.set(onSkin ? positions.subarray(nearest * 3, nearest * 3 + 3) : center, at * 3);
		sides[at] = side;
	};
	for (const label of labels) if (label.members?.length) {
		const right = label.members.filter((i) => sides[i] === 1);
		const left = label.members.filter((i) => sides[i] === -1);
		const cohort = right.length > left.length ? right : left;
		center(label.point, cohort, cohort[0]!, true);
		if (label.kind === "continent") lobes[label.point] = domains[cohort[0]!] ?? 0;
	}
	const byId = new Map(ids.map((id, i) => [id, i]));
	for (const chain of input.chains) {
		const junction = byId.get(chain.id), conclusion = index.get(chain.conclusion);
		if (conclusion === undefined || junction === undefined || junction < nodes.length) continue;
		center(junction, [conclusion, ...chain.premises.flatMap((id) => index.has(id) ? [index.get(id)!] : [])], conclusion, false);
	}
	const { parents } = brain;
	parents.set(positions);
	for (const [i, parent] of birthParents) parents.set(positions.subarray(parent * 3, parent * 3 + 3), i * 3);
	for (const [i, { from, to, kind }] of edges.entries()) {
		const a = positions.subarray(from * 3, from * 3 + 3), b = positions.subarray(to * 3, to * 3 + 3);
		const offset = i * (BRAIN_FIBER_STEPS + 1) * 3;
		const cross = sides[from] !== sides[to] || kind === "bridge";
		const middle: Point = cross ? CALLOSUM : [sides[from]! * 94, 13, (a[2]! + b[2]!) * 0.43];
		for (let step = 0; step <= BRAIN_FIBER_STEPS; step++) {
			const t = step / BRAIN_FIBER_STEPS;
			const end = t < 0.5 ? a : b;
			const half = Math.abs(2 * t - 1);
			for (let axis = 0; axis < 3; axis++) {
				const chord = a[axis]! + (b[axis]! - a[axis]!) * t;
				fibers[offset + step * 3 + axis] = cross
					? middle[axis]! + (end[axis]! - middle[axis]!) * half ** 1.65
					: chord + (middle[axis]! - chord) * Math.sin(Math.PI * t) * 0.45;
			}
		}
		fibers.set(a, offset); fibers.set(b, offset + BRAIN_FIBER_STEPS * 3);
	}
	return brain;
}

/** Splat reviewed nodes in the same surface coordinates used by the cortex mesh. */
export function buildBrainCoverage(brain: BrainGeometry, lit: Uint8Array) {
	const field = new Uint8Array(BRAIN_FIELD * BRAIN_FIELD * 2);
	const radius = 8;
	for (let i = 0; i < lit.length; i++) {
		if (!lit[i]) continue;
		const x = brain.chart[i * 2]! * BRAIN_FIELD;
		const z = brain.chart[i * 2 + 1]! * BRAIN_FIELD;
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
