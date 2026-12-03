import assert from "node:assert/strict";
import { test } from "node:test";
import { TerrainLayer, terrainGridForView } from "../components/graph-terrain-layer.ts";
import type { TerrainReply, TerrainRequest } from "../components/graph-terrain.worker.ts";

const view = { x: 0, y: 0, k: 1, width: 300, height: 200, dpr: 1 };

test("terrain view shares a world lattice and refines at higher zoom or DPR", () => {
	const base = terrainGridForView(view);
	const pan = terrainGridForView({ ...view, x: 63, y: 47 });
	assert.equal(base.step, pan.step);
	assert.equal((base.minX - pan.minX) % base.step, 0);
	assert.equal((base.minY - pan.minY) % base.step, 0);
	assert.equal(terrainGridForView({ ...view, k: 4 }).step, base.step / 4);
	assert.equal(terrainGridForView({ ...view, dpr: 2 }).step, base.step / 2);
});

test("reset terminates in-flight terrain, ignores its stale reply, and transfers fresh points", () => {
	class StubWorker {
		message?: TerrainRequest;
		transfer?: Transferable[];
		terminated = false;
		onmessage?: (event: { data: TerrainReply }) => void;
		postMessage(message: TerrainRequest, transfer: Transferable[]) {
			this.message = message;
			this.transfer = transfer;
		}
		terminate() { this.terminated = true; }
	}
	const workers: StubWorker[] = [];
	const layer = new TerrainLayer(() => assert.fail("obsolete response triggered a repaint"), () => {
		const worker = new StubWorker();
		workers.push(worker);
		return worker as unknown as Worker;
	});
	const ctx = {} as CanvasRenderingContext2D;
	const points = new Float64Array([0, 0, 1]);
	layer.reset(points);
	assert.equal(layer.paint(ctx, view), false, "node drawing can proceed before the worker returns");
	const old = workers[0]!;
	assert.deepEqual(old.transfer, [points.buffer]);
	const stale = { ...old.message!, pixels: new Uint8ClampedArray(), contourLines: new Float64Array(), indexLines: new Float64Array(), width: 0, height: 0 };
	layer.reset(new Float64Array([25, 25, 0]));
	assert.equal(old.terminated, true);
	old.onmessage!({ data: stale });
	assert.equal(layer.paint(ctx, view), false);
	assert.ok(workers[1]!.message!.version > stale.version);
	layer.reset();
	assert.equal(workers[1]!.terminated, true);
});
