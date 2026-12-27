export type BrainMesh = {
	positions: Float32Array;
	normals: Float32Array;
	chart: Float32Array;
	grooves: Float32Array;
	parts: Float32Array;
	indexes: Uint16Array;
	previewIndexes: Uint16Array;
};

type CortexSampler = {
	faces: Uint16Array;
	areas: Float64Array;
};
export type BrainAnatomy = { mesh: BrainMesh; left: CortexSampler; right: CortexSampler };

let anatomy: Promise<BrainAnatomy> | undefined;
export function loadBrainAnatomy() {
	return anatomy ??= readBrainAnatomy();
}

async function readBrainAnatomy(): Promise<BrainAnatomy> {
	const { default: encoded, previewFaces } = await import("./graph-brain-anatomy.asset.ts");
	const compressed = Uint8Array.from(atob(encoded), (byte) => byte.charCodeAt(0));
	const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
	const buffer = await new Response(stream).arrayBuffer();
	const [vertices, faces, leftCount, rightCount, leftFaces, rightFaces] = new Uint16Array(buffer, 0, 6);
	const points = new Int16Array(buffer, 12, vertices! * 3);
	const coordinates = new Uint16Array(buffer, points.byteOffset + points.byteLength, vertices! * 2);
	const indexes = new Uint16Array(buffer, coordinates.byteOffset + coordinates.byteLength, faces! * 3);
	const sources = new Int8Array(buffer, indexes.byteOffset + indexes.byteLength, vertices! * 3);
	const relief = new Uint8Array(buffer, sources.byteOffset + sources.byteLength, vertices!);
	const samples = new DataView(buffer, relief.byteOffset + relief.byteLength);
	const positions = Float32Array.from(points, (value) => value / 16);
	const parts = new Float32Array(vertices!).fill(2);
	parts.fill(-1, 0, leftCount!);
	parts.fill(1, leftCount!, leftCount! + rightCount!);
	const sampler = (count: number, offset: number): CortexSampler => {
		const faces = new Uint16Array(count);
		const areas = new Float64Array(count);
		let area = 0;
		for (let i = 0; i < count; i++) {
			const face = samples.getUint16((i + offset) * 2, true);
			faces[i] = face;
			const a = indexes[face * 3]! * 3, b = indexes[face * 3 + 1]! * 3, c = indexes[face * 3 + 2]! * 3;
			const ux = positions[b]! - positions[a]!, uy = positions[b + 1]! - positions[a + 1]!, uz = positions[b + 2]! - positions[a + 2]!;
			const vx = positions[c]! - positions[a]!, vy = positions[c + 1]! - positions[a + 1]!, vz = positions[c + 2]! - positions[a + 2]!;
			area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
			areas[i] = area;
		}
		return { faces, areas };
	};
	const chart = Float32Array.from(coordinates, (value) => value / 65535);
	const normals = Float32Array.from(sources, (value) => value / 127);
	const grooves = Float32Array.from(relief, (value) => value / 255);
	const previewBytes = Uint8Array.from(atob(previewFaces), byte => byte.charCodeAt(0));
	const previewIndexes = new Uint16Array(previewBytes.buffer);
	return { mesh: { positions, normals, indexes, previewIndexes, chart, parts, grooves }, left: sampler(leftFaces!, 0), right: sampler(rightFaces!, leftFaces!) };
}
