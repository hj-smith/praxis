// A worker must load the scalar-field module without evaluating the browser core barrel (DOM clients).
// eslint-disable-next-line import/no-restricted-paths
import { createTerrainSampler, paintTerrainGrid, sampleTerrainGrid, type TerrainField, type TerrainGrid, type TerrainPatch } from "../src/core/graph-terrain.ts";

// eslint-disable-next-line import/no-restricted-paths
import { computeGraphNextSteps, type GraphNextStep } from "../src/core/graph-route.ts";

export interface GraphNextStepsRequest {
	nextSteps: Parameters<typeof computeGraphNextSteps>[0];
}

export interface GraphNextStepsReply {
	steps: GraphNextStep[];
}

export interface TerrainRequest {
	version: number;
	grid: TerrainGrid;
	dark: boolean;
	points?: Float64Array<ArrayBuffer>;
	memory?: Float64Array<ArrayBuffer>;
}

export interface TerrainReply extends TerrainPatch {
	version: number;
}

/** Raw samples are x, y, retrievability, due, and struggling. When recall is
 *  unknown the caller supplies a neutral value, so an unstudied area stays neutral. */
export function memoryWeaknessSampler(memory: Float64Array) {
	const points = new Float64Array(memory.length / 5 * 3);
	for (let i = 0, p = 0; i < memory.length; i += 5) {
		points[p++] = memory[i]!;
		points[p++] = memory[i + 1]!;
		const forgetting = 1 - Math.max(0, Math.min(1, memory[i + 2]!));
		points[p++] = 0.55 * forgetting + 0.30 * memory[i + 3]! + 0.15 * memory[i + 4]!;
	}
	return createTerrainSampler(points);
}

/** Tint using the same bilinear grid as elevation. Contour coordinates and
 *  hillshade still come from elevation, even at maximum weakness. */
export function tintMemoryWeakness(patch: TerrainPatch, field: TerrainField<Float32Array>, dark: boolean): void {
	const { pixels, width, height, grid: { pixelsPerCell } } = patch;
	const { values, columns } = field;
	const red = dark ? 181 : 182, green = dark ? 72 : 66, blue = dark ? 78 : 87;
	for (let y = 0, p = 0; y < height; y++) {
		const gy = (y + 0.5) / pixelsPerCell;
		const row = Math.floor(gy), fy = gy - row;
		for (let x = 0; x < width; x++, p += 4) {
			const gx = (x + 0.5) / pixelsPerCell;
			const col = Math.floor(gx), fx = gx - col;
			const i = (row + 1) * columns + col + 1;
			const top = values[i]! * (1 - fx) + values[i + 1]! * fx;
			const bottom = values[i + columns]! * (1 - fx) + values[i + columns + 1]! * fx;
			const tint = 0.76 * (top * (1 - fy) + bottom * fy);
			pixels[p] = pixels[p]! + (red - pixels[p]!) * tint;
			pixels[p + 1] = pixels[p + 1]! + (green - pixels[p + 1]!) * tint;
			pixels[p + 2] = pixels[p + 2]! + (blue - pixels[p + 2]!) * tint;
		}
	}
}

const scope = globalThis as unknown as {
	onmessage: (event: MessageEvent<TerrainRequest | GraphNextStepsRequest>) => void;
	postMessage: (reply: TerrainReply | GraphNextStepsReply, transfer?: Transferable[]) => void;
};

let sampler: ReturnType<typeof createTerrainSampler>;
let previous: TerrainField<Float32Array> | undefined;
let weakness: ReturnType<typeof memoryWeaknessSampler> | undefined;
let previousWeakness: TerrainField<Float32Array> | undefined;
let step: number;
if (typeof self !== "undefined") scope.onmessage = ({ data }) => {
	if ("nextSteps" in data) {
		scope.postMessage({ steps: computeGraphNextSteps(data.nextSteps) });
		return;
	}
	const { version, grid, dark, points, memory } = data;
	if (points) {
		sampler = createTerrainSampler(points);
		previous = undefined;
		weakness = memory ? memoryWeaknessSampler(memory) : undefined;
		previousWeakness = undefined;
	}
	const field = sampleTerrainGrid(sampler, grid, step === grid.step ? previous : undefined);
	previous = field;
	const patch = paintTerrainGrid(field, grid, sampler.bounds, dark);
	if (weakness) {
		previousWeakness = sampleTerrainGrid(weakness, grid, step === grid.step ? previousWeakness : undefined);
		tintMemoryWeakness(patch, previousWeakness, dark);
	}
	step = grid.step;
	scope.postMessage({ version, ...patch }, [patch.pixels.buffer, patch.contourLines.buffer, patch.indexLines.buffer]);
};
