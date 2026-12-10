import { buildSpaceGeometry, buildSpaceTerrain, type SpaceGeometry, type SpaceInput, type TerrainInput } from "../src/core/graph-space-kernel.ts";

type TerrainRequest = Omit<TerrainInput, "geometry">;
export type SpaceWorkerRequest = { generation: number } &
	({ type: "geometry"; input: SpaceInput } | { type: "terrain"; version: number; input: TerrainRequest });
export type SpaceWorkerReply = { generation: number } &
	({ type: "geometry"; geometry: SpaceGeometry } | { type: "terrain"; version: number; field: Float32Array });

let geometry: SpaceGeometry;
self.onmessage = ({ data }: MessageEvent<SpaceWorkerRequest>) => {
	if (data.type === "geometry") {
		geometry = buildSpaceGeometry(data.input);
		self.postMessage({ type: "geometry", generation: data.generation, geometry } satisfies SpaceWorkerReply);
	} else {
		const field = buildSpaceTerrain({ ...data.input, geometry });
		self.postMessage({ type: "terrain", generation: data.generation, version: data.version, field } satisfies SpaceWorkerReply, { transfer: [field.buffer] });
	}
};
