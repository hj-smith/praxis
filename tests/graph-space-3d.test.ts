import React from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import * as THREE from "three";
import {
	GraphSpace3D, GraphSpace3DView, buildGraphSpaceScene, disposeGraphSpaceObject,
	GRAPH_SPACE_HEIGHT, fitGraphSpaceCamera, graphSpaceAnchor, graphSpaceArrow, graphSpacePalette, graphSpaceViewport, raycastGraphSpaceNode,
	type GraphSpace3DNode, type GraphSpaceRenderer,
} from "../components/graph-space-3d.tsx";

const node = (id: string, x = 0, y = 0, elevation = 0): GraphSpace3DNode => ({
	id, x, y, elevation, level: elevation * 3, label: `Label ${id}`, memory: "unpracticed",
});
const palette = graphSpacePalette(false);
const resources: THREE.Object3D[] = [];
const viewers: GraphSpace3DView[] = [];
afterEach(() => {
	for (const view of viewers.splice(0)) view.dispose();
	for (const resource of resources.splice(0)) disposeGraphSpaceObject(resource);
});

function scene(nodes: GraphSpace3DNode[], edges: Array<{ from: string; to: string }> = [], visible = new Set(nodes.map((n) => n.id))) {
	const result = buildGraphSpaceScene(nodes, edges, visible, palette);
	resources.push(result.group);
	return result;
}

describe("real 3D graph geometry", () => {
	it("uses volumes and elevation without mutating frozen layout records", () => {
		const nodes = [Object.freeze(node("a", 10, 20)), Object.freeze(node("b", 110, 120, 1))];
		const original = JSON.stringify(nodes);
		const result = scene(nodes, [Object.freeze({ from: "a", to: "b" })]);
		assert.equal(JSON.stringify(nodes), original);
		assert.equal(result.nodes.get("a")!.mesh.geometry.type, "SphereGeometry");
		assert.equal(result.nodes.get("b")!.mesh.position.y - result.nodes.get("a")!.mesh.position.y, GRAPH_SPACE_HEIGHT);
		assert.ok(Math.abs(result.nodes.get("b")!.mesh.position.x - result.nodes.get("a")!.mesh.position.x - 100 * result.scale) < 1e-9);
		assert.ok(Math.abs(result.nodes.get("b")!.mesh.position.z - result.nodes.get("a")!.mesh.position.z - 100 * result.scale) < 1e-9);
		// The raised terrain sits under the nodes and is never pickable.
		const terrain = result.group.children.find((object) => object.userData.kind === "terrain");
		assert.ok(terrain);
		assert.ok(!result.pickObjects.includes(terrain!));
		assert.ok(result.group.children.some((object) => object.userData.kind === "arrow"));
		assert.ok(result.pickObjects.every((object) => object instanceof THREE.Mesh));
	});

	it("joins co-premises headlessly and draws only the outgoing arrowhead", () => {
		const result = scene([node("a", -80), node("b", 80), node("arg_join", 0, 60, 0.5), node("c", 0, 150, 1)], [
			{ from: "a", to: "arg_join" }, { from: "b", to: "arg_join" }, { from: "arg_join", to: "c" },
		]);
		assert.deepEqual([...result.nodes.keys()], ["a", "b", "c"]);
		assert.equal(result.group.children.filter((o) => o.userData.kind === "junction").length, 1);
		assert.equal(result.group.children.filter((o) => o.userData.kind === "edge").length, 3);
		assert.equal(result.group.children.filter((o) => o.userData.kind === "arrow").length, 1);
		assert.ok(!result.group.children.some((o) => o.userData.nodeId === "arg_join"));
	});

	it("applies historical visibility to nodes, edges, geometry, picking and fit bounds", () => {
		const nodes = [node("past", 0), node("future", 1_000_000), node("arg_unused", 5_000_000)];
		const result = scene(nodes, [{ from: "past", to: "future" }], new Set(["past", "arg_unused"]));
		assert.deepEqual([...result.nodes.keys()], ["past"]);
		assert.equal(result.group.children.filter((object) => object.userData.kind !== "terrain").length, 1);
		assert.equal(result.pickObjects.length, 1);
		assert.ok(result.bounds.getSize(new THREE.Vector3()).length() < 30);
		assert.ok(!result.fitKey.includes("future"));
		assert.ok(!result.fitKey.includes("arg_unused"));
	});

	it("handles empty/hidden graphs, duplicate edges, dangling ids and invalid coordinates", () => {
		const empty = scene([node("hidden")], [], new Set());
		assert.equal(empty.group.children.length, 0);
		assert.ok(empty.bounds.isEmpty());
		const result = scene([node("a"), node("a"), node("bad", NaN), node("b", 100)], [
			{ from: "a", to: "b" }, { from: "a", to: "b" }, { from: "absent", to: "b" }, { from: "a", to: "bad" },
		]);
		assert.deepEqual([...result.nodes.keys()], ["a", "b"]);
		assert.equal(result.group.children.filter((o) => o.userData.kind === "edge").length, 1);
	});

	it("keeps a stable fit key for theme, memory, label and selection-only changes", () => {
		const first = scene([node("a"), node("b", 100)]);
		const second = buildGraphSpaceScene([{ ...node("a"), label: "renamed", memory: "stable" }, node("b", 100)], [], new Set(["a", "b"]), graphSpacePalette(true));
		resources.push(second.group);
		assert.equal(first.fitKey, second.fitKey);
		assert.notEqual((first.nodes.get("a")!.mesh.material as THREE.MeshStandardMaterial).color.getHexString(),
			(second.nodes.get("a")!.mesh.material as THREE.MeshStandardMaterial).color.getHexString());
	});
});

describe("3D arrows", () => {
	it("trims the source and target sphere and orients a head along the 3D segment", () => {
		const from = new THREE.Vector3(0, 0, 0), to = new THREE.Vector3(30, 40, 0);
		const arrow = graphSpaceArrow(from, to, 6, 6, true)!;
		assert.ok(Math.abs(arrow.start.distanceTo(from) - 6) < 1e-9);
		assert.ok(Math.abs(arrow.tip.distanceTo(to) - 6) < 1e-9);
		assert.ok(Math.abs(arrow.shaftEnd.distanceTo(arrow.tip) - arrow.headLength) < 1e-9);
		assert.equal(arrow.direction.length(), 1);
		assert.ok(arrow.shaftLength > 0);
	});
	it("meets junction centers without a cone and rejects coincident/overlapping endpoints", () => {
		const from = new THREE.Vector3(), to = new THREE.Vector3(100, 0, 0);
		const arrow = graphSpaceArrow(from, to, 6, 0, false)!;
		assert.equal(arrow.headLength, 0);
		assert.ok(arrow.tip.equals(to));
		assert.ok(arrow.shaftEnd.equals(to));
		assert.equal(graphSpaceArrow(from, from, 0, 0, true), null);
		assert.equal(graphSpaceArrow(from, new THREE.Vector3(5, 0, 0), 6, 6, true), null);
	});
});

describe("perspective and fit", () => {
	it("uses true perspective, making a near volume larger than an equal far volume", () => {
		const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 1000);
		camera.position.z = 100; camera.lookAt(0, 0, 0); camera.updateMatrixWorld();
		const near = new THREE.Vector3(6, 0, 50).project(camera).x;
		const far = new THREE.Vector3(6, 0, -50).project(camera).x;
		assert.ok(near > far * 2.9);
	});
	it("fits every corner at several orbit angles in landscape and portrait", () => {
		const bounds = new THREE.Box3(new THREE.Vector3(-250, -10, -140), new THREE.Vector3(300, 166, 200));
		for (const aspect of [0.48, 1, 2.4]) for (const angle of [0, 1, 2, 3]) {
			const fit = fitGraphSpaceCamera(bounds, aspect);
			const camera = new THREE.PerspectiveCamera(42, aspect, 0.01, fit.distance * 30);
			camera.position.copy(fit.target).add(new THREE.Vector3(Math.sin(angle), 0.6, Math.cos(angle)).normalize().multiplyScalar(fit.distance));
			camera.lookAt(fit.target); camera.updateMatrixWorld();
			for (const x of [bounds.min.x, bounds.max.x]) for (const y of [bounds.min.y, bounds.max.y]) for (const z of [bounds.min.z, bounds.max.z]) {
				const p = new THREE.Vector3(x, y, z).project(camera);
				assert.ok(Math.abs(p.x) < 1 && Math.abs(p.y) < 1, `${aspect} angle ${angle}: ${p.toArray()}`);
			}
		}
	});
	it("has finite useful fits for one node and no graph", () => {
		for (const bounds of [new THREE.Box3(), new THREE.Box3(new THREE.Vector3(), new THREE.Vector3())]) {
			const fit = fitGraphSpaceCamera(bounds, 0.5);
			assert.ok(Number.isFinite(fit.distance) && fit.distance > 50);
			assert.ok(fit.target.toArray().every(Number.isFinite));
		}
	});
	it("returns container pixels when whole-interface CSS zoom scales the screen", () => {
		assert.deepEqual(graphSpaceAnchor({ left: 100, top: 50, width: 1280, height: 960 }, 640, 480, 740, 530), { x: 320, y: 240 });
	});
});

describe("first-surface raycasting and depth", () => {
	it("picks the nearest real sphere and respects hidden objects", () => {
		const near = new THREE.Mesh(new THREE.SphereGeometry(6), new THREE.MeshBasicMaterial());
		const far = new THREE.Mesh(near.geometry, near.material);
		near.position.z = 10; far.position.z = -20;
		near.userData = { kind: "node", nodeId: "near" }; far.userData = { kind: "node", nodeId: "far" };
		const root = new THREE.Group(); root.add(near, far); root.updateMatrixWorld(true); resources.push(root);
		const ray = new THREE.Raycaster(new THREE.Vector3(0, 0, 100), new THREE.Vector3(0, 0, -1));
		assert.equal(raycastGraphSpaceNode(ray, [far, near]), "near");
		near.visible = false;
		assert.equal(raycastGraphSpaceNode(ray, [far, near]), "far");
	});
	it("never selects through an arrow, shaft, or junction and cannot pick arg_ ids", () => {
		const real = new THREE.Mesh(new THREE.SphereGeometry(6), new THREE.MeshBasicMaterial());
		real.userData = { kind: "node", nodeId: "real" };
		const front = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 2), real.material);
		front.position.z = 20;
		const root = new THREE.Group(); root.add(real, front); root.updateMatrixWorld(true); resources.push(root);
		const ray = new THREE.Raycaster(new THREE.Vector3(0, 0, 100), new THREE.Vector3(0, 0, -1));
		for (const kind of ["arrow", "edge", "junction"]) {
			front.userData = { kind };
			assert.equal(raycastGraphSpaceNode(ray, [real, front]), null);
		}
		front.userData = { kind: "node", nodeId: "arg_join" };
		assert.equal(raycastGraphSpaceNode(ray, [real, front]), null);
	});
	it("raycasts the actual cone and cylinder geometry built for relationships", () => {
		const result = scene([node("a", -100), node("b", 100)], [{ from: "a", to: "b" }]);
		for (const kind of ["edge", "arrow"]) {
			const mesh = result.group.children.find((o) => o.userData.kind === kind)!;
			const ray = new THREE.Raycaster(mesh.position.clone().add(new THREE.Vector3(0, 50, 0)), new THREE.Vector3(0, -1, 0));
			assert.ok(ray.intersectObject(mesh, false).length > 0, kind);
			assert.equal(raycastGraphSpaceNode(ray, result.pickObjects), null);
		}
	});
});

describe("GPU resource ownership", () => {
	it("disposes shared geometry, materials and textures exactly once", () => {
		const root = new THREE.Group(), geometry = new THREE.SphereGeometry(), texture = new THREE.Texture();
		const material = new THREE.MeshBasicMaterial({ map: texture });
		root.add(new THREE.Mesh(geometry, material), new THREE.Mesh(geometry, material));
		let geometries = 0, materials = 0, textures = 0;
		geometry.addEventListener("dispose", () => geometries++); material.addEventListener("dispose", () => materials++); texture.addEventListener("dispose", () => textures++);
		disposeGraphSpaceObject(root);
		assert.deepEqual({ geometries, materials, textures }, { geometries: 1, materials: 1, textures: 1 });
		assert.equal(root.children.length, 0);
	});
});

// DOM/renderer-adapter checks use real Three cameras, OrbitControls, geometry and raycasting.
// Only GPU submission and text rasterization are stubbed; no server or real learner data is touched.
const dom = parseHTML("<html><body></body></html>");
let nextFrame = 0;
const frames = new Map<number, FrameRequestCallback>();
class TestResizeObserver {
	static latest: TestResizeObserver;
	disconnected = false;
	constructor(readonly callback: () => void) { TestResizeObserver.latest = this; }
	observe() {}
	disconnect() { this.disconnected = true; }
}
Object.assign(globalThis, {
	window: dom.window, document: dom.document,
	getComputedStyle: () => ({ fontFamily: "Barlow", getPropertyValue: () => "" }),
	requestAnimationFrame: (callback: FrameRequestCallback) => { frames.set(++nextFrame, callback); return nextFrame; },
	cancelAnimationFrame: (id: number) => { frames.delete(id); },
	ResizeObserver: TestResizeObserver,
});
Object.assign(dom.window, { devicePixelRatio: 3 });
Object.defineProperty(dom.window.HTMLCanvasElement.prototype, "getContext", { value: () => null });
function flushFrames() {
	const pending = [...frames]; frames.clear();
	for (const [, callback] of pending) callback(0);
}
function adapter(throwsOnRender = false) {
	const container = dom.document.createElement("div"), canvas = dom.document.createElement("canvas");
	container.appendChild(canvas); dom.document.body.appendChild(container);
	let width = 640, height = 480;
	Object.defineProperties(container, { clientWidth: { get: () => width }, clientHeight: { get: () => height } });
	Object.defineProperties(canvas, { clientWidth: { get: () => width }, clientHeight: { get: () => height } });
	container.getBoundingClientRect = canvas.getBoundingClientRect = () => ({ x: 100, y: 50, left: 100, top: 50, right: 100 + width, bottom: 50 + height, width, height, toJSON() {} });
	Object.assign(canvas, { setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture: () => false, focus() {} });
	const stats = { renders: 0, disposes: 0, losses: 0, dpr: 0, size: [0, 0] };
	const renderer: GraphSpaceRenderer = {
		setPixelRatio: (dpr) => { stats.dpr = dpr; }, setSize: (w, h) => { stats.size = [w, h]; },
		render: () => { stats.renders++; if (throwsOnRender) throw new Error("GPU lost"); },
		dispose: () => { stats.disposes++; }, forceContextLoss: () => { stats.losses++; },
	};
	const selected: Array<{ id: string; anchor: { x: number; y: number } }> = [];
	const contexts: Array<string | null> = [];
	let unavailable = 0, stage = 0;
	const view = new GraphSpace3DView(canvas, container, {
		onSelect: (id, anchor) => selected.push({ id, anchor }), onContext: (id) => contexts.push(id),
		onUnavailable: () => { unavailable++; }, onStageClick: () => { stage++; },
	}, () => renderer);
	viewers.push(view);
	const nodes = [node("a", -100), node("b", 100, 50, 1)];
	view.setData(nodes, [{ from: "a", to: "b" }], new Set(["a", "b"]), false);
	return { view, canvas, container, nodes, stats, selected, contexts, unavailable: () => unavailable, stage: () => stage,
		resize: (w: number, h: number) => { width = w; height = h; TestResizeObserver.latest.callback(); } };
}
function key(canvas: HTMLCanvasElement, value: string, shiftKey = false) {
	const event = new dom.window.Event("keydown", { cancelable: true });
	Object.assign(event, { key: value, shiftKey }); canvas.dispatchEvent(event);
	return event;
}

describe("view controls, resize and disposal", () => {
	it("renders on demand, caps DPR, preserves camera on memory/theme changes and refits history", () => {
		const a = adapter(); flushFrames();
		assert.equal(a.stats.renders, 1); assert.equal(frames.size, 0); assert.equal(a.stats.dpr, 2);
		a.view.zoom(0.6); flushFrames();
		const before = a.view.camera.position.clone();
		a.view.setData(a.nodes.map((n) => ({ ...n, memory: "stable" })), [], new Set(["a", "b"]), true);
		assert.ok(a.view.camera.position.equals(before));
		a.view.setData(a.nodes, [], new Set(["a"]), true); flushFrames();
		assert.ok(!a.view.camera.position.equals(before));
		assert.equal(frames.size, 0);
	});
	it("resizes to portrait and updates actual projection and backing dimensions", () => {
		const a = adapter(); a.resize(390, 700); flushFrames();
		assert.equal(a.view.camera.aspect, 390 / 700);
		assert.deepEqual(a.stats.size, [390, 700]);
		assert.ok(Number.isFinite(a.view.camera.projectionMatrix.elements[0]));
	});
	it("supports keyboard orbit, pan, zoom, fit and selection clearing without data writes", () => {
		const a = adapter(), saved = JSON.stringify(a.nodes), before = a.view.camera.position.clone();
		assert.equal(key(a.canvas, "ArrowRight").defaultPrevented, true);
		assert.ok(!a.view.camera.position.equals(before));
		const target = a.view.controls.target.clone(); key(a.canvas, "ArrowUp", true);
		assert.ok(!a.view.controls.target.equals(target));
		const distance = a.view.camera.position.distanceTo(a.view.controls.target); key(a.canvas, "+");
		assert.ok(a.view.camera.position.distanceTo(a.view.controls.target) < distance);
		key(a.canvas, "Home"); key(a.canvas, "Escape");
		assert.ok(a.stage() >= 4);
		assert.equal(JSON.stringify(a.nodes), saved);
	});
	it("centers native node-picker selection and returns container-relative anchors", () => {
		const a = adapter();
		a.view.selectNode("a");
		assert.equal(a.selected[0]!.id, "a");
		const viewport = graphSpaceViewport(640, 480);
		assert.ok(Math.abs(a.selected[0]!.anchor.x - viewport.x) < 1e-8);
		assert.ok(Math.abs(a.selected[0]!.anchor.y - viewport.y) < 1e-8);
		assert.ok(a.selected[0]!.anchor.x > 0 && a.selected[0]!.anchor.x < 640);
		assert.ok(a.selected[0]!.anchor.y > 0 && a.selected[0]!.anchor.y < 480);
		const pointer = new dom.window.Event("contextmenu", { cancelable: true });
		Object.assign(pointer, { clientX: 100 + viewport.x, clientY: 50 + viewport.y });
		a.canvas.dispatchEvent(pointer);
		assert.equal(a.contexts.at(-1), "a", "raycasting and anchors agree after optical viewport offset");
		a.view.selectNode("arg_missing"); assert.equal(a.selected.length, 1);
	});
	it("removes frame, resize and input listeners, disposes renderer, and releases the context", () => {
		const a = adapter(), observer = TestResizeObserver.latest;
		assert.ok(frames.size > 0);
		a.view.dispose(); a.view.dispose();
		assert.equal(frames.size, 0); assert.ok(observer.disconnected);
		assert.equal(a.stats.disposes, 1); assert.equal(a.stats.losses, 1);
		const before = a.stage(); key(a.canvas, "Home"); assert.equal(a.stage(), before);
	});
	it("notifies once and cleans up when WebGL is lost", () => {
		const a = adapter();
		const event = new dom.window.Event("webglcontextlost", { cancelable: true });
		a.canvas.dispatchEvent(event);
		assert.ok(event.defaultPrevented);
		assert.equal(a.unavailable(), 1); assert.equal(a.stats.disposes, 1); assert.equal(frames.size, 0);
		a.canvas.dispatchEvent(new dom.window.Event("webglcontextlost")); assert.equal(a.unavailable(), 1);
	});
	it("handles GPU render failure without an endless frame loop", () => {
		const a = adapter(true); flushFrames();
		assert.equal(a.unavailable(), 1); assert.equal(a.stats.disposes, 1); assert.equal(frames.size, 0);
	});
});

describe("component access and scope", () => {
	it("renders labeled native controls with touch targets and excludes junction/hidden labels", () => {
		const html = renderToStaticMarkup(React.createElement(GraphSpace3D, {
			nodes: [node("real"), node("arg_join"), node("hidden")], edges: [], visibleIds: new Set(["real", "arg_join"]), dark: false,
			onSelect() {}, onStageClick() {},
		}));
		assert.match(html, /data-testid="graph-space-3d-canvas"/);
		assert.match(html, /aria-label="3D knowledge graph"/);
		assert.match(html, /aria-label="Select a node"/);
		assert.equal((html.match(/min-h-11/g) ?? []).length, 4);
		assert.match(html, /value="real"/);
		assert.ok(!html.includes("Label arg_join") && !html.includes("Label hidden"));
		assert.match(html, /Arrow keys orbit/);
	});
});
