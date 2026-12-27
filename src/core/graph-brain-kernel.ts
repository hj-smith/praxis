import type { BrainAnatomy } from "./graph-brain-anatomy.ts";
import type { SpaceEdge, SpaceGeometry, SpaceInput } from "./graph-space-kernel.ts";

export const BRAIN_WIDTH = 450;
export const BRAIN_DEPTH = 576;
export const BRAIN_HEIGHT = 530;
export const BRAIN_FIELD = 128;
export const BRAIN_FIBER_STEPS = 9;
export const BRAIN_SULCUS_GAP = 24;
const BRAIN_MEDIAL_MARGIN = 12;
const BRAIN_PLATE_GAP = 6;
type Side = -1 | 1;
type Point = [number, number, number];
type Patch = { indices: number[]; domain: number; plate: string };
type DomainGroup = { domain: number; patches: Patch[]; count: number };
type Sample = { point: Point; placed: Point; normal: Point; u: number; v: number };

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
		const placed: Point = [point[0] + normal[0] * 2.1, point[1] + normal[1] * 2.1, point[2] + normal[2] * 2.1];
		result.push({ point, placed, normal, u: interpolate(chart, 2, 0), v: interpolate(chart, 2, 1) });
	}
	return result;
}

/** Scatter a single continent's plate patches inside its exclusive 3D cortical lobe using 3D spatial subdivision. */
function scatterPlates3D(
	patches: Patch[],
	samples: Sample[],
	count: number,
	write: (index: number, sample: Sample, domain: number) => void,
) {
	if (!count || !samples.length) return;
	if (patches.length === 1) {
		const { indices, domain } = patches[0]!;
		// Order samples spatially along the dominant 3D axis inside the plate so nodes distribute evenly without clumping.
		let minZ = Infinity, maxZ = -Infinity, minY = Infinity, maxY = -Infinity;
		for (const s of samples) {
			if (s.placed[2] < minZ) minZ = s.placed[2];
			if (s.placed[2] > maxZ) maxZ = s.placed[2];
			if (s.placed[1] < minY) minY = s.placed[1];
			if (s.placed[1] > maxY) maxY = s.placed[1];
		}
		const primaryAxis = maxZ - minZ >= maxY - minY ? 2 : 1;
		const secondaryAxis = primaryAxis === 2 ? 1 : 2;
		const ordered = samples.slice().sort((a, b) => a.placed[primaryAxis]! - b.placed[primaryAxis]! || a.placed[secondaryAxis]! - b.placed[secondaryAxis]!);
		for (let i = 0; i < count; i++) {
			const pick = Math.min(ordered.length - 1, Math.floor((i + 0.5) * ordered.length / count));
			write(indices[i]!, ordered[pick]!, domain);
		}
		return;
	}
	let left = 1, weight = patches[0]!.indices.length;
	while (left < patches.length - 1 && weight + patches[left]!.indices.length / 2 < count / 2) weight += patches[left++]!.indices.length;
	const rightWeight = count - weight;
	let minZ = Infinity, maxZ = -Infinity, minY = Infinity, maxY = -Infinity;
	for (const s of samples) {
		if (s.placed[2] < minZ) minZ = s.placed[2];
		if (s.placed[2] > maxZ) maxZ = s.placed[2];
		if (s.placed[1] < minY) minY = s.placed[1];
		if (s.placed[1] > maxY) maxY = s.placed[1];
	}
	const axis: 1 | 2 = maxZ - minZ >= maxY - minY ? 2 : 1;
	const ordered = samples.slice().sort((a, b) => a.placed[axis]! - b.placed[axis]!);
	const split = Math.max(1, Math.min(ordered.length - 1, Math.round(ordered.length * weight / count)));
	const cut = ordered[split]!.placed[axis]!;
	const leftWithGap = ordered.filter((s) => s.placed[axis]! <= cut - BRAIN_PLATE_GAP / 2);
	const rightWithGap = ordered.filter((s) => s.placed[axis]! >= cut + BRAIN_PLATE_GAP / 2);
	if (leftWithGap.length >= weight && rightWithGap.length >= rightWeight) {
		scatterPlates3D(patches.slice(0, left), leftWithGap, weight, write);
		scatterPlates3D(patches.slice(left), rightWithGap, rightWeight, write);
	} else {
		scatterPlates3D(patches.slice(0, left), ordered.slice(0, split), weight, write);
		scatterPlates3D(patches.slice(left), ordered.slice(split), rightWeight, write);
	}
}

/**
 * Split a pool of cortex surface samples into two strictly disjoint 3D regions separated by a physical
 * sulcal gap along `axis` (1 = superior/inferior Y, 2 = anterior/posterior Z).
 * Guarantees max(partA.placed[axis]) < min(partB.placed[axis]) (or vice-versa when descending).
 */
function splitPoolWithSulcus(
	pool: Sample[],
	axis: 1 | 2,
	fracA: number,
	minCountA: number,
	minCountB: number,
	descending: boolean,
): { poolA: Sample[]; poolB: Sample[] } {
	const ordered = pool.slice().sort((a, b) =>
		descending ? b.placed[axis]! - a.placed[axis]! : a.placed[axis]! - b.placed[axis]!,
	);
	const n = ordered.length;
	const needA = Math.max(1, minCountA);
	const needB = Math.max(1, minCountB);
	const targetIdx = Math.max(needA, Math.min(n - needB, Math.round(n * fracA)));
	const targetCut = ordered[Math.min(n - 1, targetIdx)]!.placed[axis]!;

	// Try decreasing sulcal gap widths from BRAIN_SULCUS_GAP down to a strict positive separation.
	const gapCandidates = [BRAIN_SULCUS_GAP, 20, 16, 12, 8, 4, 1];
	for (const gap of gapCandidates) {
		const half = gap / 2;
		const sliceAt = (cut: number) => descending
			? {
				poolA: ordered.filter((s) => s.placed[axis]! >= cut + half),
				poolB: ordered.filter((s) => s.placed[axis]! <= cut - half),
			}
			: {
				poolA: ordered.filter((s) => s.placed[axis]! <= cut - half),
				poolB: ordered.filter((s) => s.placed[axis]! >= cut + half),
			};
		const direct = sliceAt(targetCut);
		if (direct.poolA.length >= needA && direct.poolB.length >= needB) return direct;

		// Search valid cut window around targetIdx where both sides retain enough samples.
		const lo = ordered[Math.min(n - 1, Math.max(0, needA - 1))]!.placed[axis]!;
		const hi = ordered[Math.max(0, Math.min(n - 1, n - needB))]!.placed[axis]!;
		const midCut = (lo + hi) / 2;
		const centered = sliceAt(midCut);
		if (centered.poolA.length >= needA && centered.poolB.length >= needB) return centered;
	}

	// Absolute fallback (degenerate tiny pool): strict index split ensuring no shared coordinate where possible.
	return { poolA: ordered.slice(0, targetIdx), poolB: ordered.slice(targetIdx) };
}

/**
 * Recursively partition a hemisphere's continents into strictly non-overlapping 3D anatomical lobes
 * (disjoint 3D axis-aligned bounding boxes separated by physical sulcal gaps along Y and Z).
 */
function partitionDomains3D(
	groups: DomainGroup[],
	pool: Sample[],
	write: (index: number, sample: Sample, domain: number) => void,
	preferredAxis: 1 | 2,
) {
	if (!groups.length || !pool.length) return;
	if (groups.length === 1) {
		const group = groups[0]!;
		scatterPlates3D(group.patches, pool, group.count, write);
		return;
	}
	const totalNodes = groups.reduce((sum, g) => sum + g.count, 0);
	let splitIdx = 1;
	let weightA = groups[0]!.count;
	while (splitIdx < groups.length - 1 && weightA + groups[splitIdx]!.count / 2 < totalNodes / 2) {
		weightA += groups[splitIdx++]!.count;
	}
	const weightB = totalNodes - weightA;
	const groupsA = groups.slice(0, splitIdx);
	const groupsB = groups.slice(splitIdx);

	let minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
	for (const s of pool) {
		if (s.placed[1] < minY) minY = s.placed[1];
		if (s.placed[1] > maxY) maxY = s.placed[1];
		if (s.placed[2] < minZ) minZ = s.placed[2];
		if (s.placed[2] > maxZ) maxZ = s.placed[2];
	}
	const spanY = maxY - minY;
	const spanZ = maxZ - minZ;
	// Respect preferredAxis when its span is ample (ensures dorsal/ventral Y separation on right hemisphere
	// and balanced 2D anatomical lobes across frontal/parietal/temporal/occipital regions).
	const axis: 1 | 2 = preferredAxis === 1
		? (spanY >= Math.max(90, spanZ * 0.42) ? 1 : 2)
		: (spanZ >= Math.max(90, spanY * 0.42) ? 2 : 1);

	// Blend node-count share with group-count floor so smaller disciplines still occupy a clear, legible lobe.
	const countFrac = weightA / Math.max(1, totalNodes);
	const groupFrac = groupsA.length / groups.length;
	const fracA = Math.max(0.18, Math.min(0.82, countFrac * 0.65 + groupFrac * 0.35));

	// Descending Y puts earlier domains in superior/dorsal cortex (low v) and later domains in inferior/ventral cortex (high v).
	const { poolA, poolB } = splitPoolWithSulcus(pool, axis, fracA, weightA, weightB, true);
	const nextAxis: 1 | 2 = axis === 1 ? 2 : 1;
	partitionDomains3D(groupsA, poolA, write, nextAxis);
	partitionDomains3D(groupsB, poolB, write, nextAxis);
}

function filterHemispherePool(samples: Sample[], side: Side, minNeeded: number): Sample[] {
	const filtered = samples.filter((s) => (side === 1 ? s.placed[0] >= BRAIN_MEDIAL_MARGIN : s.placed[0] <= -BRAIN_MEDIAL_MARGIN));
	if (filtered.length >= Math.max(minNeeded * 2, 16)) return filtered;
	const relaxed = samples.filter((s) => (side === 1 ? s.placed[0] >= 4 : s.placed[0] <= -4));
	return relaxed.length >= minNeeded ? relaxed : samples;
}

function resolveDisciplines(input: SpaceInput, ids: Map<string, number>): Uint16Array {
	const { nodes, regions } = input;
	const continents = regions
		.filter(({ kind }) => kind === "continent")
		.sort((a, b) => b.members.length - a.members.length || a.id.localeCompare(b.id));
	const continentIndexById = new Map(continents.map((c, i) => [c.id, i] as const));
	const discipline = new Uint16Array(nodes.length);
	const assigned = new Uint8Array(nodes.length);

	// Pass 1: Direct continent region membership, then explicit node.continent.
	for (const [i, region] of continents.entries()) {
		for (const id of region.members) {
			const index = ids.get(id);
			if (index === undefined || assigned[index]) continue;
			assigned[index] = 1;
			discipline[index] = i;
		}
	}
	for (let i = 0; i < nodes.length; i++) {
		if (assigned[i]) continue;
		const cid = nodes[i]!.continent;
		if (cid && continentIndexById.has(cid)) {
			discipline[i] = continentIndexById.get(cid)!;
			assigned[i] = 1;
		}
	}

	if (continents.length === 0) return discipline;

	// Build node -> plate lookup from both node.plate and plate regions.
	const nodePlate = new Map<number, string>();
	for (let i = 0; i < nodes.length; i++) {
		if (nodes[i]!.plate) nodePlate.set(i, nodes[i]!.plate!);
	}
	for (const region of regions) {
		if (region.kind !== "plate") continue;
		for (const id of region.members) {
			const index = ids.get(id);
			if (index !== undefined && !nodePlate.has(index)) nodePlate.set(index, region.id);
		}
	}

	const majorityDomain = (countsMap: Map<string, Map<number, number>>) => {
		const resolved = new Map<string, number>();
		for (const [key, counts] of countsMap) {
			let bestDomain = 0, bestCount = -1;
			for (const [d, count] of counts) {
				if (count > bestCount || (count === bestCount && d < bestDomain)) {
					bestDomain = d;
					bestCount = count;
				}
			}
			resolved.set(key, bestDomain);
		}
		return resolved;
	};

	// Pass 2: Inherit continent from plate majority.
	const plateCounts = new Map<string, Map<number, number>>();
	for (let i = 0; i < nodes.length; i++) {
		const plateId = nodePlate.get(i);
		if (!plateId || !assigned[i]) continue;
		let counts = plateCounts.get(plateId);
		if (!counts) plateCounts.set(plateId, counts = new Map());
		const d = discipline[i]!;
		counts.set(d, (counts.get(d) ?? 0) + 1);
	}
	const plateDomain = majorityDomain(plateCounts);
	for (let i = 0; i < nodes.length; i++) {
		if (assigned[i]) continue;
		const plateId = nodePlate.get(i);
		const inherited = plateId ? plateDomain.get(plateId) : undefined;
		if (inherited !== undefined) {
			discipline[i] = inherited;
			assigned[i] = 1;
		}
	}

	// Pass 3: Inherit continent from sourceId majority so nodes lacking continentId stay with their source's discipline.
	const sourceCounts = new Map<string, Map<number, number>>();
	for (let i = 0; i < nodes.length; i++) {
		const sourceId = nodes[i]!.sourceId;
		if (!sourceId || !assigned[i]) continue;
		let counts = sourceCounts.get(sourceId);
		if (!counts) sourceCounts.set(sourceId, counts = new Map());
		const d = discipline[i]!;
		counts.set(d, (counts.get(d) ?? 0) + 1);
	}
	const sourceDomain = majorityDomain(sourceCounts);
	const unmappedSourceDomains = new Map<string, number>();
	let nextFallbackDomain = continents.length;
	for (let i = 0; i < nodes.length; i++) {
		if (assigned[i]) continue;
		const sourceId = nodes[i]!.sourceId;
		if (sourceId) {
			const inherited = sourceDomain.get(sourceId);
			if (inherited !== undefined) {
				discipline[i] = inherited;
				assigned[i] = 1;
				continue;
			}
			let isolated = unmappedSourceDomains.get(sourceId);
			if (isolated === undefined) {
				isolated = nextFallbackDomain++;
				unmappedSourceDomains.set(sourceId, isolated);
			}
			discipline[i] = isolated;
			assigned[i] = 1;
		}
	}

	// Pass 4: Truly orphan nodes (no continent, plate continent, or sourceId) get an isolated trailing lobe, never domain 0.
	const orphanDomain = nextFallbackDomain;
	for (let i = 0; i < nodes.length; i++) {
		if (assigned[i]) continue;
		discipline[i] = orphanDomain;
		assigned[i] = 1;
	}
	return discipline;
}

function layoutNodes(input: SpaceInput, ids: Map<string, number>, anatomy: BrainAnatomy, brain: BrainGeometry) {
	const { nodes } = input;
	if (!nodes.length) return;
	const { positions, normals, sides, domains, chart } = brain;
	const discipline = resolveDisciplines(input, ids);

	const order = (a: number, b: number) => nodes[a]!.point.y - nodes[b]!.point.y || nodes[a]!.id.localeCompare(nodes[b]!.id);
	const platesByKey = new Map<string, Patch>();
	for (const [i, node] of nodes.entries()) {
		const domain = discipline[i]!;
		const plate = node.plate ?? "";
		const key = `${domain}/${plate}`;
		let patch = platesByKey.get(key);
		if (!patch) platesByKey.set(key, patch = { indices: [], domain, plate });
		patch.indices.push(i);
	}
	const byDomain = new Map<number, DomainGroup>();
	for (const patch of platesByKey.values()) {
		patch.indices.sort(order);
		let group = byDomain.get(patch.domain);
		if (!group) byDomain.set(patch.domain, group = { domain: patch.domain, patches: [], count: 0 });
		group.patches.push(patch);
		group.count += patch.indices.length;
	}
	const domainGroups = [...byDomain.values()].sort((a, b) => a.domain - b.domain);
	for (const group of domainGroups) {
		group.patches.sort((a, b) => b.indices.length - a.indices.length || a.plate.localeCompare(b.plate));
	}

	const place = (side: Side) => (index: number, sample: Sample, domain: number) => {
		const { placed, normal, u, v } = sample;
		positions[index * 3] = placed[0];
		positions[index * 3 + 1] = placed[1];
		positions[index * 3 + 2] = placed[2];
		normals.set(normal, index * 3);
		chart[index * 2] = u;
		chart[index * 2 + 1] = v;
		sides[index] = side;
		domains[index] = domain;
	};

	// Single-continent graph: balance plates naturally across left & right hemispheres.
	if (domainGroups.length === 1) {
		const group = domainGroups[0]!;
		const rightTarget = Math.ceil(group.count / 2);
		let capacity = rightTarget;
		const left: Patch[] = [], right: Patch[] = [];
		for (const patch of group.patches) {
			if (patch.indices.length <= capacity && capacity > patch.indices.length / 2 + Math.floor(group.count / 16)) {
				right.push({ ...patch, indices: patch.indices.slice() });
				capacity -= patch.indices.length;
			} else {
				left.push({ ...patch, indices: patch.indices.slice() });
			}
		}
		for (let i = 0; capacity > 0 && i < left.length; i++) {
			const patch = left[i]!;
			const take = Math.min(patch.indices.length, capacity);
			right.push({ domain: patch.domain, plate: patch.plate, indices: patch.indices.splice(patch.indices.length - take) });
			capacity -= take;
		}
		const activeLeft = left.filter((p) => p.indices.length > 0);
		const leftCount = activeLeft.reduce((sum, p) => sum + p.indices.length, 0);
		const rightCount = group.count - leftCount;
		if (leftCount > 0) {
			const pool = filterHemispherePool(surfaceSamples(anatomy, -1, Math.max(leftCount * 8, 400)), -1, leftCount);
			scatterPlates3D(activeLeft, pool, leftCount, place(-1));
		}
		if (rightCount > 0) {
			const pool = filterHemispherePool(surfaceSamples(anatomy, 1, Math.max(rightCount * 8, 400)), 1, rightCount);
			scatterPlates3D(right, pool, rightCount, place(1));
		}
		return;
	}

	// Two-continent graph where the primary continent holds > 50% of all nodes:
	// keep hemispheres balanced while enforcing a strict 3D anterior/posterior Z sulcus between the two continents.
	if (domainGroups.length === 2 && domainGroups[0]!.count > nodes.length / 2) {
		const primary = domainGroups[0]!;
		const secondary = domainGroups[1]!;
		const rightCount = Math.max(secondary.count, Math.ceil(nodes.length / 2));
		const mainRightCount = rightCount - secondary.count;
		const leftCount = nodes.length - rightCount;
		const left: Patch[] = [], rightMain: Patch[] = [];
		let capacity = mainRightCount;
		for (const patch of primary.patches) {
			if (capacity > 0 && patch.indices.length <= capacity && capacity > patch.indices.length / 2 + Math.floor(nodes.length / 16)) {
				rightMain.push({ ...patch, indices: patch.indices.slice() });
				capacity -= patch.indices.length;
			} else {
				left.push({ ...patch, indices: patch.indices.slice() });
			}
		}
		for (let i = 0; capacity > 0 && i < left.length; i++) {
			const patch = left[i]!;
			const take = Math.min(patch.indices.length, capacity);
			rightMain.push({ domain: patch.domain, plate: patch.plate, indices: patch.indices.splice(patch.indices.length - take) });
			capacity -= take;
		}
		const activeLeft = left.filter((p) => p.indices.length > 0);
		const rightPoolAll = filterHemispherePool(surfaceSamples(anatomy, 1, Math.max(rightCount * 12, 1000)), 1, rightCount);
		const fracMain = Math.max(0.25, Math.min(0.75, mainRightCount / Math.max(1, rightCount)));
		const { poolA: rightMainPool, poolB: secondaryPool } = splitPoolWithSulcus(
			rightPoolAll, 2, fracMain, Math.max(1, mainRightCount), secondary.count, false,
		);
		const maxMainZ = rightMainPool.reduce((m, s) => Math.max(m, s.placed[2]), -Infinity);
		if (leftCount > 0 && activeLeft.length > 0) {
			const leftRaw = filterHemispherePool(surfaceSamples(anatomy, -1, Math.max(leftCount * 12, 1000)), -1, leftCount);
			const leftConstrained = leftRaw.filter((s) => s.placed[2] <= maxMainZ);
			scatterPlates3D(activeLeft, leftConstrained.length >= leftCount ? leftConstrained : leftRaw, leftCount, place(-1));
		}
		if (mainRightCount > 0) {
			scatterPlates3D(rightMain, rightMainPool, mainRightCount, place(1));
		}
		scatterPlates3D(secondary.patches, secondaryPool, secondary.count, place(1));
		return;
	}

	// Multi-continent graph (2 balanced continents or >= 3 continents):
	// Assign every continent atomically to a single hemisphere so hemispheres are physically isolated by the longitudinal fissure,
	// then partition each hemisphere into strictly non-overlapping 3D anatomical lobes with physical sulcal gaps.
	const leftGroups: DomainGroup[] = [];
	const rightGroups: DomainGroup[] = [];
	let leftTotal = 0;
	let rightTotal = 0;

	if (domainGroups.length === 2) {
		leftGroups.push(domainGroups[0]!);
		leftTotal += domainGroups[0]!.count;
		rightGroups.push(domainGroups[1]!);
		rightTotal += domainGroups[1]!.count;
	} else {
		leftGroups.push(domainGroups[0]!);
		leftTotal += domainGroups[0]!.count;
		rightGroups.push(domainGroups[1]!);
		rightTotal += domainGroups[1]!.count;
		rightGroups.push(domainGroups[2]!);
		rightTotal += domainGroups[2]!.count;
		for (let k = 3; k < domainGroups.length; k++) {
			const group = domainGroups[k]!;
			if (leftTotal < rightTotal * 0.72) {
				leftGroups.push(group);
				leftTotal += group.count;
			} else {
				rightGroups.push(group);
				rightTotal += group.count;
			}
		}
	}

	if (leftGroups.length > 0) {
		const sampleCount = Math.max(leftTotal * 10, leftGroups.length * 450, 1400);
		const leftPool = filterHemispherePool(surfaceSamples(anatomy, -1, sampleCount), -1, leftTotal);
		partitionDomains3D(leftGroups, leftPool, place(-1), 2);
	}
	if (rightGroups.length > 0) {
		const sampleCount = Math.max(rightTotal * 10, rightGroups.length * 450, 1400);
		const rightPool = filterHemispherePool(surfaceSamples(anatomy, 1, sampleCount), 1, rightTotal);
		// Start right-hemisphere secondary lobes with superior/inferior Y cut so dorsal/ventral lobes separate cleanly in 3D and UV.
		partitionDomains3D(rightGroups, rightPool, place(1), 1);
	}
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
		// Anchor region labels strictly within their majority continent domain (and majority hemisphere) so labels never cross lobes.
		const domainCounts = new Map<number, number>();
		for (const member of label.members) {
			const d = domains[member] ?? 0;
			domainCounts.set(d, (domainCounts.get(d) ?? 0) + 1);
		}
		let majorDomain = domains[label.members[0]!] ?? 0;
		let bestCount = -1;
		for (const [d, count] of domainCounts) {
			if (count > bestCount || (count === bestCount && d < majorDomain)) {
				majorDomain = d;
				bestCount = count;
			}
		}
		const sameDomain = label.members.filter((i) => (domains[i] ?? 0) === majorDomain);
		const right = sameDomain.filter((i) => sides[i] === 1);
		const left = sameDomain.filter((i) => sides[i] === -1);
		const cohort = right.length > left.length ? right : left;
		if (cohort.length) {
			center(label.point, cohort, cohort[0]!, true);
			if (label.kind === "continent") lobes[label.point] = domains[cohort[0]!] ?? 0;
		}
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
