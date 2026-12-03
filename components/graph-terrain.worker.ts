// A worker must load the scalar-field module without evaluating the browser core barrel (DOM clients).
// eslint-disable-next-line import/no-restricted-paths
import { createTerrainSampler, paintTerrainGrid, sampleTerrainGrid, type TerrainField, type TerrainGrid, type TerrainPatch } from "../src/core/graph-terrain.ts";

export interface TerrainRequest {
	version: number;
	grid: TerrainGrid;
	dark: boolean;
	points?: Float64Array<ArrayBuffer>;
}

export interface TerrainReply extends TerrainPatch {
	version: number;
}

const scope = self as unknown as {
	onmessage: (event: MessageEvent<TerrainRequest>) => void;
	postMessage: (reply: TerrainReply, transfer: Transferable[]) => void;
};

let sampler: ReturnType<typeof createTerrainSampler>;
let previous: TerrainField<Float32Array> | undefined;
let step: number;
scope.onmessage = ({ data: { version, grid, dark, points } }) => {
	if (points) {
		sampler = createTerrainSampler(points);
		previous = undefined;
	}
	const field = sampleTerrainGrid(sampler, grid, step === grid.step ? previous : undefined);
	previous = field;
	step = grid.step;
	const patch = paintTerrainGrid(field, grid, sampler.bounds, dark);
	scope.postMessage({ version, ...patch }, [patch.pixels.buffer, patch.contourLines.buffer, patch.indexLines.buffer]);
};
