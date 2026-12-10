import { buildSpaceGeometry, buildSpaceTerrain, type SpaceGeometry, type SpaceInput, type TerrainInput } from "../src/core/graph-space-kernel.ts";
import { loadBrainAnatomy, type BrainMesh } from "../src/core/graph-brain-anatomy.ts";
import { buildBrainCoverage } from "../src/core/graph-brain-kernel.ts";

type TerrainRequest = Omit<TerrainInput, "geometry"> & { lit: Uint8Array };
export type SpaceWorkerRequest = { generation: number } &
	({ type: "geometry"; input: SpaceInput } | { type: "terrain"; version: number; input: TerrainRequest });
export type SpaceWorkerReply = { generation: number } &
	({ type: "geometry"; geometry: SpaceGeometry; mesh: BrainMesh } | { type: "terrain"; version: number; field: Float32Array; coverage: Uint8Array });

let geometry: SpaceGeometry;
self.onmessage = ({ data }: MessageEvent<SpaceWorkerRequest>) => {
	if (data.type === "geometry") {
		void loadBrainAnatomy().then((anatomy) => {
			geometry = buildSpaceGeometry(data.input, anatomy);
			self.postMessage({ type: "geometry", generation: data.generation, geometry, mesh: anatomy.mesh } satisfies SpaceWorkerReply);
		}).catch((error: unknown) => self.reportError(error));
	} else {
		const field = buildSpaceTerrain({ ...data.input, geometry });
		const coverage = buildBrainCoverage(geometry.brain, data.input.lit);
		self.postMessage({ type: "terrain", generation: data.generation, version: data.version, field, coverage } satisfies SpaceWorkerReply, { transfer: [field.buffer, coverage.buffer] });
	}
};
