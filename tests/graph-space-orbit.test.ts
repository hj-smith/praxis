import assert from "node:assert/strict";
import test from "node:test";
import { BoxGeometry, PerspectiveCamera, Vector3 } from "three";
import { CortexSurface, NO_HIT, SpaceOrbit } from "../components/graph-space-orbit.ts";

const vector = (x: number, y: number, z: number) => new Vector3(x, y, z);

function view(surface?: CortexSurface) {
	const camera = new PerspectiveCamera(46, 2000 / 1190, 0.8, 8500);
	const witness = vector(0, 0, 0);
	const orbit = new SpaceOrbit(camera, () => {
		const projected = witness.clone().project(camera);
		return Math.max(Math.abs(projected.x), Math.abs(projected.y)) < 0.85 && Math.abs(projected.z) < 1;
	}, (ray, max) => surface?.intersect(ray, max) ?? NO_HIT);
	orbit.bounds.set(vector(-100, -100, -100), vector(100, 100, 100));
	return { camera, orbit };
}

test("rotation keeps an off-center picked point at the same pixel through the poles", () => {
	const { camera, orbit } = view();
	const point = vector(6, 0, 0);
	orbit.go(orbit.lookAt(vector(0, 0, 32), vector(0, 0, 0)));
	orbit.setPivot(point);
	const before = point.clone().project(camera);
	for (let i = 0; i < 100; i++) orbit.orbit(0, 14, 1190, 1 / 60);
	const after = point.clone().project(camera);
	assert.ok(Math.hypot(before.x - after.x, before.y - after.y) < 1e-6);
	assert.ok(camera.position.y < -15, `camera height ${camera.position.y}`);
});

test("zoom repeatedly approached a picked skin point without crossing it or leaving the frame", () => {
	const box = new BoxGeometry(30, 30, 30);
	const surface = new CortexSurface(box.getAttribute("position").array as Float32Array, box.index!.array as Uint16Array);
	const { camera, orbit } = view(surface);
	const point = vector(0, 0, 15);
	orbit.go(orbit.lookAt(vector(0, 0, 90), point.clone()));
	for (let i = 0; i < 30; i++) orbit.zoom(point, -0.7, 0.1, 150);
	assert.ok(camera.position.z >= 17.999 && camera.position.z <= 18.1, `camera depth ${camera.position.z}`);
	assert.ok(camera.near < 1);
	for (let i = 0; i < 7; i++) orbit.zoom(point, 0.45, 6, 150);
	assert.ok(camera.position.z > 29, `camera pulled out to ${camera.position.z}`);
});

test("panning stays within orbit bounds without snapping nodes back from the screen edge", () => {
	const { camera, orbit } = view();
	orbit.go(orbit.lookAt(vector(0, 0, 12), vector(0, 0, 0)));
	for (let i = 0; i < 20; i++) orbit.pan(300, 200, 1190);
	assert.ok(orbit.bounds.containsPoint(orbit.target));
	const projected = vector(0, 0, 0).project(camera);
	assert.ok(Math.max(Math.abs(projected.x), Math.abs(projected.y)) >= 0.85);
});

test("a permitted entry crosses a closed surface and can still turn", () => {
	const box = new BoxGeometry(30, 30, 30);
	const surface = new CortexSurface(box.getAttribute("position").array as Float32Array, box.index!.array as Uint16Array);
	const { camera, orbit } = view(surface);
	orbit.permitEntry = true;
	const point = vector(0, 0, 0);
	orbit.go(orbit.lookAt(vector(0, 0, 90), point.clone()));
	for (let i = 0; i < 40; i++) orbit.zoom(point, -0.55, 4, 150);
	assert.ok(camera.position.z < 14, `camera stayed outside at ${camera.position.z}`);
	assert.ok(Math.abs(camera.position.z - 4) < 0.4, `camera depth ${camera.position.z}`);
	const before = camera.position.clone();
	orbit.orbit(24, 0, 1190, 1 / 60);
	assert.ok(camera.position.distanceTo(before) > 0.2, "rotation froze at the surface");
	for (let i = 0; i < 12; i++) orbit.zoom(point, 0.45, 4, 150);
	assert.ok(camera.position.z > 20, `camera did not pull back out, z=${camera.position.z}`);
});
