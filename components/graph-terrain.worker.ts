// A worker must load the scalar-field module without evaluating the browser core barrel (DOM clients).
// eslint-disable-next-line import/no-restricted-paths
import { createTerrainPatchBuilder, memoryWeaknessPoints, type TerrainGrid, type TerrainPatch } from "../src/core/graph-terrain-kernel.ts";
// eslint-disable-next-line import/no-restricted-paths
export { memoryWeaknessSampler, tintMemoryWeakness } from "../src/core/graph-terrain-kernel.ts";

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

const scope = globalThis as unknown as {
	onmessage: (event: MessageEvent<TerrainRequest | GraphNextStepsRequest>) => void;
	postMessage: (reply: TerrainReply | GraphNextStepsReply, transfer?: Transferable[]) => void;
};

let buildPatch: ReturnType<typeof createTerrainPatchBuilder>;
if (typeof self !== "undefined") scope.onmessage = ({ data }) => {
	if ("nextSteps" in data) {
		scope.postMessage({ steps: computeGraphNextSteps(data.nextSteps) });
		return;
	}
	const { version, grid, dark, points, memory } = data;
	if (points) {
		const weakness = memory ? memoryWeaknessPoints(memory) : undefined;
		// The worker transfers the pixel buffer to the canvas thread.
		buildPatch = createTerrainPatchBuilder(points, dark, weakness, false);
	}
	const patch = buildPatch(grid);
	scope.postMessage({ version, ...patch }, [patch.pixels.buffer, patch.contourLines.buffer, patch.indexLines.buffer]);
};
