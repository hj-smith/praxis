"use client";

import { useEffect, useId, useRef, useState } from "react";
import { GitForkIcon, Maximize2Icon, MinusIcon, PlusIcon } from "lucide-react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { useI18n } from "@/lib/i18n";
import { marchingSquares, sampleTerrainField } from "@/src/core";

export interface GraphSpace3DNode {
	id: string;
	x: number;
	y: number;
	label: string;
	level: number;
	elevation: number;
	memory: "unpracticed" | "forgotten" | "due" | "stable" | "fading";
}

export interface GraphSpace3DProps {
	nodes: GraphSpace3DNode[];
	edges: Array<{ from: string; to: string }>;
	visibleIds: ReadonlySet<string>;
	dark: boolean;
	onSelect: (id: string, anchor: { x: number; y: number }) => void;
	onContext?: (id: string | null, anchor: { x: number; y: number }) => void;
	onStageClick: () => void;
	onUnavailable?: () => void;
	selectedId?: string | null;
	highlightedIds?: ReadonlySet<string>;
	/** Optional controlled lineage-focus override; when omitted, an internal toggle appears when a node is selected. */
	lineageFocus?: boolean;
}

/** Pure upstream + downstream causal cone (including co-premises on traversed arg_ junctions). */
export function computeGraphSpaceLineage(
	selectedId: string,
	edges: ReadonlyArray<{ from: string; to: string }>,
): Set<string> {
	const cone = new Set<string>([selectedId]);
	const incoming = new Map<string, string[]>();
	const outgoing = new Map<string, string[]>();
	for (const { from, to } of edges) {
		const inc = incoming.get(to) ?? [];
		inc.push(from);
		incoming.set(to, inc);
		const out = outgoing.get(from) ?? [];
		out.push(to);
		outgoing.set(from, out);
	}
	const upQueue = [selectedId];
	const seenUp = new Set<string>([selectedId]);
	while (upQueue.length > 0) {
		const cur = upQueue.shift()!;
		for (const prev of incoming.get(cur) ?? []) {
			cone.add(prev);
			if (!seenUp.has(prev)) {
				seenUp.add(prev);
				upQueue.push(prev);
			}
		}
	}
	const downQueue = [selectedId];
	const seenDown = new Set<string>([selectedId]);
	while (downQueue.length > 0) {
		const cur = downQueue.shift()!;
		for (const next of outgoing.get(cur) ?? []) {
			cone.add(next);
			if (isJunction(next)) {
				for (const coPremise of incoming.get(next) ?? []) cone.add(coPremise);
			}
			if (!seenDown.has(next)) {
				seenDown.add(next);
				downQueue.push(next);
			}
		}
	}
	return cone;
}

const NODE_RADIUS = 6;
/** Layouts are rescaled to about this width so node, arrow and label sizes read the same at any graph size. */
const TARGET_SPAN = 560;
/** Height of the most derived proposition; foundations sit on the valley floor at 0. */
export const GRAPH_SPACE_HEIGHT = 190;
const HEIGHT = GRAPH_SPACE_HEIGHT;
const DEFAULT_DIRECTION = new THREE.Vector3(0.65, 0.72, 1).normalize();
const UP = new THREE.Vector3(0, 1, 0);
const isJunction = (id: string) => id.startsWith("arg_");
const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));

export interface GraphSpacePalette {
	ground: string;
	ink: string;
	muted: string;
	purple: string;
	blue: string;
	green: string;
	/** Memory colours of the flat map, so both views mean the same thing. */
	memory: Record<GraphSpace3DNode["memory"], string>;
	/** Terrain ramp, valley to peak (the flat map's contour inks). */
	terrain: Array<[number, number, number]>;
}

export const graphSpacePalette = (dark: boolean): GraphSpacePalette => dark
	? { ground: "#142019", ink: "#e8eee2", muted: "#a8b7a1", purple: "#d778d4", blue: "#7dbce2", green: "#a2ce85",
		memory: { unpracticed: "#7d8b79", forgotten: "#f1a894", due: "#ffd966", stable: "#b4d88e", fading: "#8dc7e9" },
		terrain: [[32, 44, 30], [46, 72, 44], [98, 69, 41], [134, 90, 52]] }
	: { ground: "#ffffff", ink: "#1f2a1f", muted: "#53614f", purple: "#942392", blue: "#2a7ab0", green: "#42692b",
		memory: { unpracticed: "#a3ad9f", forgotten: "#a43c24", due: "#87610b", stable: "#42692b", fading: "#246d9c" },
		terrain: [[252, 246, 218], [223, 237, 198], [222, 196, 156], [204, 162, 114]] };

/** Resolve the same runtime tokens as the surrounding graph, including appearance overrides. */
function readPalette(element: HTMLElement, dark: boolean): GraphSpacePalette {
	const palette = graphSpacePalette(dark);
	const style = getComputedStyle(element);
	const canvas = element.ownerDocument.createElement("canvas");
	canvas.width = canvas.height = 1;
	const context = canvas.getContext("2d", { willReadFrequently: true });
	const tokens: Record<"ground" | "ink" | "muted" | "purple" | "blue" | "green", string> = {
		ground: "--background", ink: "--foreground", muted: "--muted-foreground",
		purple: "--primary", blue: "--lh-water", green: "--lh-success",
	};
	if (context) for (const key of Object.keys(tokens) as Array<keyof typeof tokens>) {
		const css = style.getPropertyValue(tokens[key]).trim();
		if (!css) continue;
		context.clearRect(0, 0, 1, 1);
		context.fillStyle = palette[key];
		context.fillStyle = css;
		context.fillRect(0, 0, 1, 1);
		const rgba = context.getImageData(0, 0, 1, 1).data;
		palette[key] = `#${Array.from(rgba).slice(0, 3).map((v) => v.toString(16).padStart(2, "0")).join("")}`;
	}
	return palette;
}

/** Screen coordinates may include the app's CSS zoom. Callbacks use container CSS pixels. */
export function graphSpaceAnchor(
	rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
	width: number,
	height: number,
	clientX: number,
	clientY: number,
): { x: number; y: number } {
	return {
		x: (clientX - rect.left) * width / Math.max(rect.width, 1),
		y: (clientY - rect.top) * height / Math.max(rect.height, 1),
	};
}

/** Leave room for the existing home panel, graph chrome, composer and timeline. */
export function graphSpaceViewport(width: number, height: number) {
	const left = width >= 640 ? Math.min(352, width * 0.4) : 20;
	const right = 20;
	const top = width >= 640 ? 64 : Math.min(320, height * 0.35);
	const bottom = width >= 640 ? Math.min(200, height * 0.4) : Math.min(268, height * 0.4);
	return {
		width: Math.max(width * 0.2, width - left - right),
		height: Math.max(height * 0.2, height - top - bottom),
		x: (left + width - right) / 2,
		y: (top + height - bottom) / 2,
	};
}

/** A bounding sphere fits at every orbit angle, also in portrait viewports. */
export function fitGraphSpaceCamera(bounds: THREE.Box3, aspect: number, fov = 42, usable = { width: 1, height: 1 }) {
	const sphere = bounds.isEmpty() ? new THREE.Sphere(new THREE.Vector3(), 48) : bounds.getBoundingSphere(new THREE.Sphere());
	const radius = Math.max(sphere.radius, 48);
	const tangent = Math.tan(THREE.MathUtils.degToRad(fov) / 2);
	const vertical = Math.atan(tangent * Math.max(0.05, usable.height));
	const horizontal = Math.atan(tangent * Math.max(0.05, aspect) * Math.max(0.05, usable.width));
	const distance = radius / Math.sin(Math.min(vertical, horizontal)) * 1.18;
	return { target: sphere.center, radius, distance };
}

/** Pure 3D arrow construction. Incoming co-premises meet at the junction without a head. */
export function graphSpaceArrow(
	from: THREE.Vector3,
	to: THREE.Vector3,
	fromRadius: number,
	toRadius: number,
	headed: boolean,
) {
	const delta = to.clone().sub(from);
	const length = delta.length();
	const available = length - fromRadius - toRadius;
	if (!Number.isFinite(available) || available <= 0.01) return null;
	const direction = delta.divideScalar(length);
	const start = from.clone().addScaledVector(direction, fromRadius);
	const tip = to.clone().addScaledVector(direction, -toRadius);
	const headLength = headed ? Math.min(11, available * 0.35) : 0;
	const shaftEnd = tip.clone().addScaledVector(direction, -headLength);
	return { start, tip, shaftEnd, direction, headLength, shaftLength: available - headLength };
}

export interface GraphSpaceScene {
	group: THREE.Group;
	bounds: THREE.Box3;
	nodes: Map<string, { node: GraphSpace3DNode; mesh: THREE.Mesh }>;
	edges: ReadonlyArray<{ from: string; to: string }>;
	pickObjects: THREE.Object3D[];
	/** Positions and membership only; a memory/theme/label update must not reset the camera. */
	fitKey: string;
	/** World-to-scene factor applied to the layout's x/y. */
	scale: number;
}

/** Presentation geometry only: never mutates the supplied graph or starts a layout simulation. */
export function buildGraphSpaceScene(
	nodes: readonly GraphSpace3DNode[],
	edges: ReadonlyArray<{ from: string; to: string }>,
	visibleIds: ReadonlySet<string>,
	palette: GraphSpacePalette,
): GraphSpaceScene {
	const group = new THREE.Group();
	const bounds = new THREE.Box3();
	const byId = new Map<string, GraphSpace3DNode>();
	for (const node of nodes) if (visibleIds.has(node.id) && !byId.has(node.id)
		&& Number.isFinite(node.x) && Number.isFinite(node.y)) byId.set(node.id, node);
	const drawnEdges = edges.filter((edge) => byId.has(edge.from) && byId.has(edge.to));
	const used = new Set(drawnEdges.flatMap(({ from, to }) => [from, to]));
	for (const [id] of byId) if (isJunction(id) && !used.has(id)) byId.delete(id);
	// Rebase large world coordinates for GPU precision, without changing any layout record.
	let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
	for (const node of byId.values()) {
		minX = Math.min(minX, node.x); maxX = Math.max(maxX, node.x);
		minY = Math.min(minY, node.y); maxY = Math.max(maxY, node.y);
	}
	const originX = byId.size ? minX / 2 + maxX / 2 : 0;
	const originY = byId.size ? minY / 2 + maxY / 2 : 0;
	const scale = TARGET_SPAN / Math.max(maxX - minX, maxY - minY, 200);
	const positions = new Map<string, THREE.Vector3>();
	const fitParts: Array<[string, number, number, number]> = [];
	for (const node of byId.values()) {
		const elevation = Number.isFinite(node.elevation) ? clamp(node.elevation, 0, 1) : 0;
		const position = new THREE.Vector3((node.x - originX) * scale, elevation * HEIGHT, (node.y - originY) * scale);
		positions.set(node.id, position);
		fitParts.push([node.id, node.x, node.y, elevation]);
		bounds.expandByPoint(position.clone().addScalar(NODE_RADIUS));
		bounds.expandByPoint(position.clone().addScalar(-NODE_RADIUS));
	}
	const result: GraphSpaceScene = {
		group, bounds, nodes: new Map(), edges: drawnEdges, pickObjects: [], fitKey: JSON.stringify(fitParts.sort((a, b) => a[0].localeCompare(b[0]))), scale,
	};
	if (!byId.size) return result;
	const terrain = buildTerrainMesh([...byId.values()].filter((node) => !isJunction(node.id)), originX, originY, scale, palette);
	if (terrain) group.add(terrain);
	const sphere = new THREE.SphereGeometry(NODE_RADIUS, 20, 14);
	const shaftGeometry = new THREE.CylinderGeometry(0.7, 0.7, 1, 7);
	const headGeometry = new THREE.ConeGeometry(2.6, 1, 10);
	const junctionGeometry = new THREE.SphereGeometry(0.85, 8, 6);
	const edgeColor = new THREE.Color(palette.blue).lerp(new THREE.Color(palette.muted), 0.55);
	const edgeMaterial = new THREE.MeshBasicMaterial({ color: edgeColor });
	const dimEdgeMaterial = new THREE.MeshBasicMaterial({ color: edgeColor, transparent: true, opacity: 0.11, depthWrite: false });
	const focusEdgeMaterial = new THREE.MeshBasicMaterial({ color: new THREE.Color(palette.purple) });
	const colors = {
		unpracticed: new THREE.Color(palette.memory.unpracticed), forgotten: new THREE.Color(palette.memory.forgotten),
		due: new THREE.Color(palette.memory.due), stable: new THREE.Color(palette.memory.stable), fading: new THREE.Color(palette.memory.fading),
	};
	const materials = new Map<GraphSpace3DNode["memory"], THREE.MeshStandardMaterial>();
	const dimMaterials = new Map<GraphSpace3DNode["memory"], THREE.MeshStandardMaterial>();
	const ownedMaterials: THREE.Material[] = [edgeMaterial, dimEdgeMaterial, focusEdgeMaterial];
	group.userData.ownedMaterials = ownedMaterials;
	for (const node of byId.values()) {
		if (isJunction(node.id)) {
			const mesh = new THREE.Mesh(junctionGeometry, edgeMaterial);
			mesh.position.copy(positions.get(node.id)!);
			mesh.userData = { kind: "junction", junctionId: node.id, baseMaterial: edgeMaterial, dimMaterial: dimEdgeMaterial, focusMaterial: focusEdgeMaterial };
			group.add(mesh); result.pickObjects.push(mesh);
			continue;
		}
		let material = materials.get(node.memory);
		let dimMaterial = dimMaterials.get(node.memory);
		if (!material || !dimMaterial) {
			material = new THREE.MeshStandardMaterial({ color: colors[node.memory], roughness: 0.85, metalness: 0 });
			dimMaterial = new THREE.MeshStandardMaterial({ color: colors[node.memory], roughness: 0.85, metalness: 0, transparent: true, opacity: 0.14, depthWrite: false });
			materials.set(node.memory, material);
			dimMaterials.set(node.memory, dimMaterial);
			ownedMaterials.push(material, dimMaterial);
		}
		const mesh = new THREE.Mesh(sphere, material);
		mesh.position.copy(positions.get(node.id)!);
		mesh.userData = { kind: "node", nodeId: node.id, baseMaterial: material, dimMaterial };
		group.add(mesh); result.pickObjects.push(mesh); result.nodes.set(node.id, { node, mesh });
	}
	const seenEdges = new Set<string>();
	for (const edge of drawnEdges) {
		const key = JSON.stringify([edge.from, edge.to]);
		if (seenEdges.has(key)) continue;
		seenEdges.add(key);
		const arrow = graphSpaceArrow(positions.get(edge.from)!, positions.get(edge.to)!,
			isJunction(edge.from) ? 0 : NODE_RADIUS, isJunction(edge.to) ? 0 : NODE_RADIUS, !isJunction(edge.to));
		if (!arrow) continue;
		const shaft = new THREE.Mesh(shaftGeometry, edgeMaterial);
		shaft.position.copy(arrow.start).lerp(arrow.shaftEnd, 0.5);
		shaft.scale.y = arrow.shaftLength;
		shaft.quaternion.setFromUnitVectors(UP, arrow.direction);
		shaft.userData = { kind: "edge", from: edge.from, to: edge.to, baseMaterial: edgeMaterial, dimMaterial: dimEdgeMaterial, focusMaterial: focusEdgeMaterial };
		group.add(shaft); result.pickObjects.push(shaft);
		if (arrow.headLength > 0) {
			const head = new THREE.Mesh(headGeometry, edgeMaterial);
			head.position.copy(arrow.tip).addScaledVector(arrow.direction, -arrow.headLength / 2);
			head.scale.y = arrow.headLength;
			head.quaternion.copy(shaft.quaternion);
			head.userData = { kind: "arrow", from: edge.from, to: edge.to, baseMaterial: edgeMaterial, dimMaterial: dimEdgeMaterial, focusMaterial: focusEdgeMaterial };
			group.add(head); result.pickObjects.push(head);
		}
	}
	// Only used resources are attached. Dispose unused shared primitives here as well.
	if (!result.nodes.size) sphere.dispose();
	if (![...byId.keys()].some(isJunction)) junctionGeometry.dispose();
	if (!group.children.some((child) => child.userData.kind === "edge")) shaftGeometry.dispose();
	if (!group.children.some((child) => child.userData.kind === "arrow")) headGeometry.dispose();
	if (!group.children.some((child) => child.userData.kind !== "node" && child.userData.kind !== "terrain")) {
		edgeMaterial.dispose(); dimEdgeMaterial.dispose(); focusEdgeMaterial.dispose();
	}
	group.updateMatrixWorld(true);
	return result;
}

/** The flat map's terrain, raised: foundations in the valleys, derived knowledge on the slopes and peaks.
 *  Nodes rest on the surface; the surface falls back to the valley floor away from any proposition. */
function buildTerrainMesh(
	nodes: readonly GraphSpace3DNode[],
	originX: number,
	originY: number,
	scale: number,
	palette: GraphSpacePalette,
): THREE.Group | null {
	if (nodes.length === 0) return null;
	const xs = nodes.map((node) => node.x), ys = nodes.map((node) => node.y);
	const span = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys), 200);
	const pad = span * 0.3;
	const bounds = { minX: Math.min(...xs) - pad, maxX: Math.max(...xs) + pad, minY: Math.min(...ys) - pad, maxY: Math.max(...ys) + pad };
	const columns = 72, rows = 72;
	const points = nodes.map((node) => ({ x: node.x, y: node.y, elevation: Number.isFinite(node.elevation) ? clamp(node.elevation, 0, 1) : 0 }));
	const field = sampleTerrainField(points, bounds, columns, rows);
	const reach = span * 0.16;
	const nearest = field.values.map((_, index) => {
		const x = bounds.minX + (bounds.maxX - bounds.minX) * (index % columns) / (columns - 1);
		const y = bounds.minY + (bounds.maxY - bounds.minY) * Math.floor(index / columns) / (rows - 1);
		let closest = Infinity;
		for (const point of points) closest = Math.min(closest, (x - point.x) ** 2 + (y - point.y) ** 2);
		return Math.sqrt(closest);
	});
	const values = field.values.map((value, index) => value * Math.exp(-((nearest[index]! / reach) ** 2)));
	// The land exists around what has been learned and fades into the page beyond it, like the flat map.
	const opacity = nearest.map((distance) => {
		const t = clamp((reach * 2.4 - distance) / (reach * 1.4), 0, 1);
		return t * t * (3 - 2 * t);
	});
	const floor = -NODE_RADIUS * 0.85;
	const toScene = (x: number, y: number, height: number) => [(x - originX) * scale, floor + height * HEIGHT, (y - originY) * scale] as const;
	const position: number[] = [], color: number[] = [], index: number[] = [];
	const ramp = palette.terrain;
	for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
		const value = values[row * columns + column]!;
		const x = bounds.minX + (bounds.maxX - bounds.minX) * column / (columns - 1);
		const y = bounds.minY + (bounds.maxY - bounds.minY) * row / (rows - 1);
		position.push(...toScene(x, y, value));
		const scaled = clamp(value, 0, 0.999) * (ramp.length - 1), band = Math.floor(scaled), mix = scaled - band;
		for (let channel = 0; channel < 3; channel++) color.push((ramp[band]![channel]! + (ramp[band + 1]![channel]! - ramp[band]![channel]!) * mix) / 255);
		color.push(opacity[row * columns + column]!);
	}
	for (let row = 0; row < rows - 1; row++) for (let column = 0; column < columns - 1; column++) {
		const a = row * columns + column, b = a + 1, c = a + columns, d = c + 1;
		index.push(a, c, b, b, c, d);
	}
	const geometry = new THREE.BufferGeometry();
	geometry.setAttribute("position", new THREE.Float32BufferAttribute(position, 3));
	geometry.setAttribute("color", new THREE.Float32BufferAttribute(color, 4));
	geometry.setIndex(index);
	geometry.computeVertexNormals();
	// Hillshade baked into the colours (the flat map's own north-west sun), so scene lights never grey the palette.
	const normals = geometry.getAttribute("normal");
	const sun = new THREE.Vector3(-0.45, 0.8, -0.4).normalize();
	for (let vertex = 0; vertex < normals.count; vertex++) {
		const shade = 0.84 + 0.2 * (normals.getX(vertex) * sun.x + normals.getY(vertex) * sun.y + normals.getZ(vertex) * sun.z);
		for (let channel = 0; channel < 3; channel++) color[vertex * 4 + channel] = clamp(color[vertex * 4 + channel]! * shade, 0, 1);
	}
	geometry.setAttribute("color", new THREE.Float32BufferAttribute(color, 4));
	// Translucent and not depth-writing: it never hides a node or an arrow, it only veils what lies behind a ridge.
	const surface = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.94, side: THREE.DoubleSide, depthWrite: false }));
	surface.renderOrder = -1;
	surface.userData = { kind: "terrain" };
	const terrain = new THREE.Group();
	terrain.userData = { kind: "terrain" };
	terrain.add(surface);
	const contours = marchingSquares({ columns, rows, values, bounds }, [0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875]);
	const linePoints: number[] = [];
	for (const segment of contours) linePoints.push(...toScene(segment.from.x, segment.from.y, segment.level), ...toScene(segment.to.x, segment.to.y, segment.level));
	if (linePoints.length > 0) {
		const lineGeometry = new THREE.BufferGeometry();
		lineGeometry.setAttribute("position", new THREE.Float32BufferAttribute(linePoints, 3));
		const lines = new THREE.LineSegments(lineGeometry, new THREE.LineBasicMaterial({ color: new THREE.Color(palette.ink), transparent: true, opacity: 0.16, depthWrite: false }));
		lines.renderOrder = -1;
		lines.userData = { kind: "terrain" };
		terrain.add(lines);
	}
	return terrain;
}

function objectIsVisible(object: THREE.Object3D): boolean {
	for (let current: THREE.Object3D | null = object; current; current = current.parent) if (!current.visible) return false;
	return true;
}

/** Real first-surface raycasting: arrows and joins occlude nodes but never become node selections. */
export function raycastGraphSpaceNode(ray: THREE.Raycaster, objects: THREE.Object3D[]): string | null {
	const hit = ray.intersectObjects(objects.filter(objectIsVisible), false)[0];
	const id = hit?.object.userData.nodeId as unknown;
	return hit?.object.userData.kind === "node" && typeof id === "string" && !isJunction(id) ? id : null;
}

/** Shared primitives, label textures and materials are released once, even when instanced by many meshes. */
export function disposeGraphSpaceObject(root: THREE.Object3D): void {
	const geometries = new Set<THREE.BufferGeometry>();
	const materials = new Set<THREE.Material>();
	const textures = new Set<THREE.Texture>();
	const owned = root.userData.ownedMaterials as THREE.Material[] | undefined;
	if (Array.isArray(owned)) for (const m of owned) materials.add(m);
	root.traverse((object) => {
		const drawable = object as THREE.Mesh;
		if (drawable.geometry) geometries.add(drawable.geometry);
		if (drawable.material) for (const material of Array.isArray(drawable.material) ? drawable.material : [drawable.material]) {
			materials.add(material);
			const map = (material as THREE.SpriteMaterial).map;
			if (map) textures.add(map);
		}
	});
	for (const texture of textures) texture.dispose();
	for (const material of materials) material.dispose();
	for (const geometry of geometries) geometry.dispose();
	root.clear();
}

type ViewerCallbacks = Pick<GraphSpace3DProps, "onSelect" | "onContext" | "onStageClick" | "onUnavailable">;
type Label = { sprite: THREE.Sprite; width: number; height: number };
/** Renderer injection is a focused lifecycle-test seam; production always uses WebGLRenderer. */
export type GraphSpaceRenderer = Pick<THREE.WebGLRenderer, "setPixelRatio" | "setSize" | "render" | "dispose"> & { forceContextLoss?: () => void };

/** DOM adapter with an on-demand frame queue. No idle render loop, inertia, storage or network activity. */
export class GraphSpace3DView {
	readonly camera = new THREE.PerspectiveCamera(42, 1, 0.1, 10000);
	readonly scene = new THREE.Scene();
	readonly controls: OrbitControls;
	private renderer: GraphSpaceRenderer;
	private data: GraphSpaceScene | null = null;
	private labels = new Map<string, Label>();
	private rings = new Map<string, THREE.Mesh>();
	private palette = graphSpacePalette(false);
	private selected: string | null = null;
	private highlighted: ReadonlySet<string> = new Set();
	private lineageFocus = false;
	private hover: string | null = null;
	private width = 1;
	private height = 1;
	private frame: number | null = null;
	private disposed = false;
	private failed = false;
	private observer: ResizeObserver | null = null;
	private press: { id: number; x: number; y: number; moved: boolean } | null = null;
	private pointers = new Set<number>();
	private ray = new THREE.Raycaster();
	private fontFamily = "sans-serif";
	private ringGeometry = new THREE.TorusGeometry(NODE_RADIUS * 1.55, 0.65, 6, 40);
	private selectionMaterial = new THREE.MeshBasicMaterial({ depthWrite: false });
	private highlightMaterial = new THREE.MeshBasicMaterial({ depthWrite: false });

	constructor(
		private canvas: HTMLCanvasElement,
		private container: HTMLElement,
		private callbacks: ViewerCallbacks,
		createRenderer: (canvas: HTMLCanvasElement) => GraphSpaceRenderer = (target) => new THREE.WebGLRenderer({
			canvas: target, antialias: true, alpha: false, powerPreference: "low-power",
		}),
	) {
		this.camera.position.copy(DEFAULT_DIRECTION).multiplyScalar(300);
		try { this.renderer = createRenderer(canvas); }
		catch (error) {
			this.ringGeometry.dispose(); this.selectionMaterial.dispose(); this.highlightMaterial.dispose();
			throw error;
		}
		this.scene.add(new THREE.HemisphereLight(0xffffff, 0x647064, 1.5));
		const light = new THREE.DirectionalLight(0xffffff, 1.4);
		light.position.set(-0.5, 1, 0.8);
		this.scene.add(light);
		this.controls = new OrbitControls(this.camera, canvas);
		this.controls.enableDamping = false;
		this.controls.minPolarAngle = 0.08;
		this.controls.maxPolarAngle = Math.PI - 0.08;
		this.controls.rotateSpeed = 0.65;
		this.controls.zoomSpeed = 0.8;
		this.controls.screenSpacePanning = true;
		this.controls.mouseButtons.RIGHT = null; // right click belongs to the existing node menu
		this.controls.addEventListener("change", this.onCameraChange);
		this.controls.addEventListener("start", this.onControlStart);
		canvas.addEventListener("pointerdown", this.onPointerDown, true);
		canvas.addEventListener("pointermove", this.onPointerMove, true);
		canvas.addEventListener("pointerup", this.onPointerUp, true);
		canvas.addEventListener("pointercancel", this.onPointerCancel);
		canvas.addEventListener("lostpointercapture", this.onPointerCancel);
		canvas.addEventListener("pointerleave", this.onPointerLeave);
		canvas.addEventListener("contextmenu", this.onContextMenu);
		canvas.addEventListener("keydown", this.onKeyDown);
		canvas.addEventListener("webglcontextlost", this.onContextLost);
		if (typeof ResizeObserver !== "undefined") {
			this.observer = new ResizeObserver(() => this.resize());
			this.observer.observe(container);
		} else window.addEventListener("resize", this.resize);
		this.resize();
		void container.ownerDocument.fonts?.ready.then(() => {
			if (this.disposed) return;
			this.clearLabels(); this.invalidate();
		});
	}

	setData(nodes: GraphSpace3DNode[], edges: GraphSpace3DProps["edges"], visible: ReadonlySet<string>, dark: boolean): void {
		if (this.disposed || this.failed) return;
		this.palette = readPalette(this.container, dark);
		this.fontFamily = getComputedStyle(this.container).fontFamily || "sans-serif";
		this.scene.background = new THREE.Color(this.palette.ground);
		this.selectionMaterial.color.set(this.palette.blue);
		this.highlightMaterial.color.set(this.palette.purple);
		const next = buildGraphSpaceScene(nodes, edges, visible, this.palette);
		const reframe = !this.data || this.data.fitKey !== next.fitKey;
		if (this.data) {
			this.clearLabels(); this.clearRings();
			this.scene.remove(this.data.group); disposeGraphSpaceObject(this.data.group);
		}
		this.data = next;
		this.scene.add(next.group);
		if (this.selected && !next.nodes.has(this.selected)) this.selected = null;
		this.hover = null;
		if (reframe) this.fit(false);
		this.invalidate();
	}

	setEmphasis(selected: string | null, highlighted: ReadonlySet<string> = new Set(), lineageFocus = false): void {
		this.selected = selected && this.data?.nodes.has(selected) ? selected : null;
		this.highlighted = highlighted;
		this.lineageFocus = lineageFocus;
		this.invalidate();
	}

	fit(resetDirection = true): void {
		if (this.disposed || this.failed || !this.data) return;
		const viewport = graphSpaceViewport(this.width, this.height);
		this.camera.setViewOffset(this.width, this.height, this.width / 2 - viewport.x, this.height / 2 - viewport.y, this.width, this.height);
		const fit = fitGraphSpaceCamera(this.data.bounds, this.camera.aspect, this.camera.fov,
			{ width: viewport.width / this.width, height: viewport.height / this.height });
		const direction = resetDirection ? DEFAULT_DIRECTION.clone() : this.camera.position.clone().sub(this.controls.target).normalize();
		if (direction.lengthSq() < 0.5) direction.copy(DEFAULT_DIRECTION);
		this.controls.target.copy(fit.target);
		this.camera.position.copy(fit.target).addScaledVector(direction, fit.distance);
		this.camera.near = Math.max(0.01, fit.distance / 10000);
		this.camera.far = Math.max(1000, fit.distance * 30);
		this.controls.minDistance = Math.max(NODE_RADIUS * 2.5, fit.distance * 0.015);
		this.controls.maxDistance = fit.distance * 12;
		this.camera.updateProjectionMatrix();
		this.controls.update();
		this.invalidate();
	}

	zoom(factor: number): void {
		if (this.disposed || this.failed || !Number.isFinite(factor) || factor <= 0) return;
		const offset = this.camera.position.clone().sub(this.controls.target);
		offset.setLength(clamp(offset.length() * factor, this.controls.minDistance, this.controls.maxDistance));
		this.camera.position.copy(this.controls.target).add(offset);
		this.controls.update();
		this.invalidate();
	}

	/** The native node picker can reach occluded/offscreen nodes by centering the view on them. */
	selectNode(id: string): void {
		const entry = this.data?.nodes.get(id);
		if (!entry || this.disposed || this.failed) return;
		const offset = this.camera.position.clone().sub(this.controls.target);
		offset.setLength(clamp(Math.min(offset.length(), 240), this.controls.minDistance, this.controls.maxDistance));
		this.controls.target.copy(entry.mesh.position);
		this.camera.position.copy(entry.mesh.position).add(offset);
		this.controls.update();
		this.selected = id;
		this.callbacks.onSelect(id, this.project(entry.mesh.position));
		this.invalidate();
	}

	private resize = (): void => {
		if (this.disposed || this.failed) return;
		this.width = Math.max(1, this.container.clientWidth);
		this.height = Math.max(1, this.container.clientHeight);
		try {
			this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
			this.renderer.setSize(this.width, this.height, false);
			this.camera.aspect = this.width / this.height;
			this.camera.updateProjectionMatrix();
			this.fit(false);
			this.invalidate();
		} catch { this.fail(); }
	};

	private project(position: THREE.Vector3): { x: number; y: number } {
		this.camera.updateMatrixWorld();
		const ndc = position.clone().project(this.camera);
		return { x: (ndc.x + 1) * this.width / 2, y: (1 - ndc.y) * this.height / 2 };
	}

	private anchor(event: { clientX: number; clientY: number }) {
		return graphSpaceAnchor(this.container.getBoundingClientRect(), this.width, this.height, event.clientX, event.clientY);
	}

	private rayAt(x: number, y: number): void {
		this.camera.updateMatrixWorld();
		this.data?.group.updateMatrixWorld(true);
		this.ray.setFromCamera(new THREE.Vector2(x / this.width * 2 - 1, 1 - y / this.height * 2), this.camera);
	}

	private pick(x: number, y: number, touch = false): string | null {
		if (!this.data || this.failed) return null;
		this.rayAt(x, y);
		const exact = raycastGraphSpaceNode(this.ray, this.data.pickObjects);
		if (exact) return exact;
		// Enlarge small targets for touch/mouse without selecting through an occluding edge or node.
		if (this.ray.intersectObjects(this.data.pickObjects, false).length) return null;
		let best: string | null = null, distance = touch ? 22 : 12;
		for (const [id, { mesh }] of this.data.nodes) {
			const ndc = mesh.position.clone().project(this.camera);
			if (Math.abs(ndc.x) > 1.1 || Math.abs(ndc.y) > 1.1 || ndc.z < -1 || ndc.z > 1) continue;
			const p = this.project(mesh.position), d = Math.hypot(x - p.x, y - p.y);
			if (d >= distance) continue;
			this.rayAt(p.x, p.y);
			if (raycastGraphSpaceNode(this.ray, this.data.pickObjects) !== id) continue;
			best = id; distance = d;
		}
		return best;
	}

	private onControlStart = (): void => { this.callbacks.onStageClick(); };
	private onCameraChange = (): void => {
		this.selected = null; this.hover = null;
		this.callbacks.onStageClick();
		this.invalidate();
	};
	private onPointerDown = (event: PointerEvent): void => {
		this.pointers.add(event.pointerId);
		if (this.pointers.size > 1) { if (this.press) this.press.moved = true; return; }
		if (event.button !== 0) return;
		const p = this.anchor(event);
		this.press = { id: event.pointerId, x: p.x, y: p.y, moved: false };
		this.canvas.focus({ preventScroll: true });
	};
	private onPointerMove = (event: PointerEvent): void => {
		const p = this.anchor(event);
		if (this.press) {
			if (Math.hypot(p.x - this.press.x, p.y - this.press.y) > 5) this.press.moved = true;
			return;
		}
		const id = this.pick(p.x, p.y, event.pointerType === "touch");
		if (id !== this.hover) { this.hover = id; this.invalidate(); }
		this.canvas.style.cursor = id ? "pointer" : "grab";
	};
	private onPointerUp = (event: PointerEvent): void => {
		this.pointers.delete(event.pointerId);
		const press = this.press;
		if (!press || press.id !== event.pointerId) return;
		this.press = null;
		const p = this.anchor(event);
		if (press.moved || Math.hypot(p.x - press.x, p.y - press.y) > 5) return;
		const id = this.pick(p.x, p.y, event.pointerType === "touch");
		if (id) {
			this.selected = id;
			this.callbacks.onSelect(id, this.project(this.data!.nodes.get(id)!.mesh.position));
		} else { this.selected = null; this.callbacks.onStageClick(); }
		this.invalidate();
	};
	private onPointerCancel = (): void => { this.press = null; this.pointers.clear(); };
	private onPointerLeave = (): void => {
		this.hover = null; this.canvas.style.cursor = "grab"; this.invalidate();
	};
	private onContextMenu = (event: MouseEvent): void => {
		event.preventDefault();
		const p = this.anchor(event);
		this.callbacks.onContext?.(this.pick(p.x, p.y), p);
	};
	private onKeyDown = (event: KeyboardEvent): void => {
		if (event.altKey || event.ctrlKey || event.metaKey) return;
		const key = event.key;
		if (key === "Home" || key.toLowerCase() === "f") this.fit();
		else if (key === "+" || key === "=") this.zoom(0.82);
		else if (key === "-" || key === "_") this.zoom(1.22);
		else if (key === "Escape") { this.selected = null; this.callbacks.onStageClick(); this.invalidate(); }
		else if (key === "Enter" && this.selected) this.selectNode(this.selected);
		else if ((key === "ContextMenu" || (key === "F10" && event.shiftKey)) && this.selected) {
			const node = this.data?.nodes.get(this.selected);
			if (node) this.callbacks.onContext?.(this.selected, this.project(node.mesh.position));
		} else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(key)) {
			const offset = this.camera.position.clone().sub(this.controls.target);
			if (event.shiftKey) {
				const pixels = this.worldPerPixel(this.controls.target) * 30;
				const shift = new THREE.Vector3(key === "ArrowLeft" ? -pixels : key === "ArrowRight" ? pixels : 0,
					key === "ArrowUp" ? pixels : key === "ArrowDown" ? -pixels : 0, 0).applyQuaternion(this.camera.quaternion);
				this.controls.target.add(shift); this.camera.position.add(shift);
			} else {
				const spherical = new THREE.Spherical().setFromVector3(offset);
				spherical.theta += key === "ArrowLeft" ? -0.12 : key === "ArrowRight" ? 0.12 : 0;
				spherical.phi = clamp(spherical.phi + (key === "ArrowUp" ? -0.12 : key === "ArrowDown" ? 0.12 : 0), 0.08, Math.PI - 0.08);
				this.camera.position.copy(this.controls.target).add(new THREE.Vector3().setFromSpherical(spherical));
			}
			this.controls.update(); this.invalidate();
		} else return;
		event.preventDefault();
	};
	private onContextLost = (event: Event): void => { event.preventDefault(); this.fail(); };

	private worldPerPixel(position: THREE.Vector3): number {
		const view = position.clone().applyMatrix4(this.camera.matrixWorldInverse);
		return Math.max(0.001, -view.z * 2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) / this.height);
	}

	private makeLabel(text: string): Label | null {
		const canvas = this.container.ownerDocument.createElement("canvas");
		const ctx = canvas.getContext("2d");
		if (!ctx) return null;
		ctx.font = `500 12px ${this.fontFamily}`;
		// One short line per node: many labels can then sit on the landscape without colliding.
		const lines: string[] = [""];
		for (const char of Array.from(text.trim()).slice(0, 100)) {
			if (ctx.measureText(lines[0]! + char + "…").width <= 120) lines[0] += char;
			else { lines[0] += "…"; break; }
		}
		const width = Math.ceil(Math.max(1, ...lines.map((line) => ctx.measureText(line).width)) + 8);
		const height = lines.length * 16 + 4;
		canvas.width = width * 2; canvas.height = height * 2;
		ctx.scale(2, 2); ctx.font = `500 12px ${this.fontFamily}`;
		ctx.textAlign = "center"; ctx.textBaseline = "top";
		ctx.lineJoin = "round"; ctx.lineWidth = 3;
		ctx.strokeStyle = this.palette.ground; ctx.fillStyle = this.palette.ink;
		lines.forEach((line, index) => {
			ctx.strokeText(line, width / 2, index * 16 + 2); ctx.fillText(line, width / 2, index * 16 + 2);
		});
		const texture = new THREE.CanvasTexture(canvas);
		texture.colorSpace = THREE.SRGBColorSpace;
		const material = new THREE.SpriteMaterial({ map: texture, depthTest: true, depthWrite: false, transparent: true, alphaTest: 0.1 });
		return { sprite: new THREE.Sprite(material), width, height };
	}

	private updateAnnotations(): void {
		if (!this.data) return;
		this.camera.updateMatrixWorld();
		const cone = this.lineageFocus && this.selected ? computeGraphSpaceLineage(this.selected, this.data.edges) : null;
		for (const child of this.data.group.children) {
			const mesh = child as THREE.Mesh;
			const ud = mesh.userData as {
				kind?: string; nodeId?: string; junctionId?: string; from?: string; to?: string;
				baseMaterial?: THREE.Material; dimMaterial?: THREE.Material; focusMaterial?: THREE.Material;
			};
			if (!ud.baseMaterial || !ud.dimMaterial) continue;
			if (!cone) {
				mesh.material = ud.baseMaterial;
			} else if (ud.kind === "node" && ud.nodeId) {
				mesh.material = cone.has(ud.nodeId) ? ud.baseMaterial : ud.dimMaterial;
			} else if (ud.kind === "junction" && ud.junctionId) {
				mesh.material = cone.has(ud.junctionId) ? (ud.focusMaterial ?? ud.baseMaterial) : ud.dimMaterial;
			} else if ((ud.kind === "edge" || ud.kind === "arrow") && ud.from && ud.to) {
				mesh.material = cone.has(ud.from) && cone.has(ud.to) ? (ud.focusMaterial ?? ud.baseMaterial) : ud.dimMaterial;
			}
		}
		const active = new Set([...this.highlighted, this.selected, this.hover].filter((id): id is string => id !== null));
		for (const [id, ring] of this.rings) if (!active.has(id) || !this.data.nodes.has(id)) {
			this.data.group.remove(ring); this.rings.delete(id);
		}
		for (const id of active) {
			const entry = this.data.nodes.get(id);
			if (!entry) continue;
			let ring = this.rings.get(id);
			if (!ring) { ring = new THREE.Mesh(this.ringGeometry, this.highlightMaterial); this.rings.set(id, ring); this.data.group.add(ring); }
			ring.material = id === this.selected || id === this.hover ? this.selectionMaterial : this.highlightMaterial;
			ring.position.copy(entry.mesh.position); ring.quaternion.copy(this.camera.quaternion);
		}
		const candidates = [...this.data.nodes].map(([id, entry]) => {
			const ndc = entry.mesh.position.clone().project(this.camera);
			const p = this.project(entry.mesh.position);
			const radius = NODE_RADIUS / this.worldPerPixel(entry.mesh.position);
			return { id, entry, ndc, p, radius, priority: id === this.selected ? 0 : id === this.hover ? 1 : this.highlighted.has(id) ? 2 : 3 };
		}).filter(({ id, ndc, radius, priority }) => (!cone || cone.has(id)) && ndc.z >= -1 && ndc.z <= 1 && Math.abs(ndc.x) < 0.94 && Math.abs(ndc.y) < 0.92
			&& (priority < 3 || radius >= 2.5 || this.data!.nodes.size <= 30))
			.sort((a, b) => a.priority - b.priority || a.ndc.z - b.ndc.z);
		const boxes: Array<{ left: number; right: number; top: number; bottom: number }> = [];
		const shown = new Set<string>();
		const limit = clamp(Math.floor(this.width * this.height / 22000), 4, 32);
		for (const candidate of candidates) {
			if (shown.size >= limit) break;
			const { id, entry, p, radius } = candidate;
			const box = { left: p.x - 64, right: p.x + 64, top: p.y + radius + 2, bottom: p.y + radius + 26 };
			if (boxes.some((b) => box.left < b.right && box.right > b.left && box.top < b.bottom && box.bottom > b.top)) continue;
			this.rayAt(p.x, p.y);
			if (raycastGraphSpaceNode(this.ray, this.data.pickObjects) !== id) continue;
			let label = this.labels.get(id);
			if (!label) { label = this.makeLabel(entry.node.label) ?? undefined; if (!label) continue; this.labels.set(id, label); this.data.group.add(label.sprite); }
			const unit = this.worldPerPixel(entry.mesh.position);
			label.sprite.position.copy(entry.mesh.position);
			label.sprite.scale.set(label.width * unit, label.height * unit, 1);
			label.sprite.center.set(0.5, 1 + (radius + 4) / label.height);
			shown.add(id); boxes.push(box);
		}
		for (const [id, label] of this.labels) if (!shown.has(id)) {
			this.data.group.remove(label.sprite); disposeGraphSpaceObject(label.sprite); this.labels.delete(id);
		}
	}

	private clearLabels(): void {
		for (const { sprite } of this.labels.values()) { sprite.removeFromParent(); disposeGraphSpaceObject(sprite); }
		this.labels.clear();
	}
	private clearRings(): void {
		for (const ring of this.rings.values()) ring.removeFromParent();
		this.rings.clear();
	}
	private invalidate = (): void => {
		if (this.disposed || this.failed || this.frame !== null) return;
		this.frame = requestAnimationFrame(() => {
			this.frame = null;
			if (this.disposed || this.failed) return;
			try { this.updateAnnotations(); this.renderer.render(this.scene, this.camera); }
			catch { this.fail(); }
		});
	};
	private fail(): void {
		if (this.failed || this.disposed) return;
		this.failed = true;
		this.dispose();
		this.callbacks.onUnavailable?.();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.frame !== null) cancelAnimationFrame(this.frame);
		this.frame = null;
		this.observer?.disconnect();
		window.removeEventListener("resize", this.resize);
		this.controls.removeEventListener("change", this.onCameraChange);
		this.controls.removeEventListener("start", this.onControlStart);
		this.controls.dispose();
		this.canvas.removeEventListener("pointerdown", this.onPointerDown, true);
		this.canvas.removeEventListener("pointermove", this.onPointerMove, true);
		this.canvas.removeEventListener("pointerup", this.onPointerUp, true);
		this.canvas.removeEventListener("pointercancel", this.onPointerCancel);
		this.canvas.removeEventListener("lostpointercapture", this.onPointerCancel);
		this.canvas.removeEventListener("pointerleave", this.onPointerLeave);
		this.canvas.removeEventListener("contextmenu", this.onContextMenu);
		this.canvas.removeEventListener("keydown", this.onKeyDown);
		this.canvas.removeEventListener("webglcontextlost", this.onContextLost);
		this.canvas.style.cursor = "";
		this.clearLabels(); this.clearRings();
		if (this.data) disposeGraphSpaceObject(this.data.group);
		this.ringGeometry.dispose(); this.selectionMaterial.dispose(); this.highlightMaterial.dispose();
		this.scene.clear();
		this.renderer.dispose(); this.renderer.forceContextLoss?.();
	}
}

const COPY = {
	en: {
		graph: "3D knowledge graph", fit: "Fit graph", zoomIn: "Zoom in", zoomOut: "Zoom out", node: "Select a node",
		lineage: "Focus reasoning lineage",
		help: "Drag to orbit; scroll or pinch to zoom. Two fingers or Shift-drag pans. Arrow keys orbit; Shift+arrows pan; + and − zoom; Home fits the graph. Choose a node from the list to inspect it. Escape closes the selection.",
		unavailable: "3D is unavailable in this browser. Use the 2D graph view.", empty: "No visible nodes.",
		unpracticed: "Unpracticed", forgotten: "Forgotten", due: "Due", stable: "Stable", fading: "Fading",
	},
	"zh-CN": {
		graph: "三维知识图谱", fit: "适应图谱", zoomIn: "放大", zoomOut: "缩小", node: "选择节点",
		lineage: "聚焦推理上下游",
		help: "拖动旋转，滚轮或双指捏合缩放。双指或按住 Shift 拖动平移。方向键旋转，Shift 加方向键平移，加减键缩放，Home 适应图谱。从列表选择节点可查看详情，Escape 关闭选择。",
		unavailable: "此浏览器无法显示三维图谱，请使用二维视图。", empty: "没有可见节点。",
		unpracticed: "未练习", forgotten: "已遗忘", due: "待复习", stable: "稳固", fading: "渐淡",
	},
};

/** Drop into the existing graph container. All callbacks are container-relative, presentation-only. */
export function GraphSpace3D(props: GraphSpace3DProps) {
	const { locale } = useI18n();
	const copy = COPY[locale];
	const helpId = useId();
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const containerRef = useRef<HTMLDivElement>(null);
	const viewerRef = useRef<GraphSpace3DView | null>(null);
	const callbacks = useRef(props);
	const [unavailable, setUnavailable] = useState(false);
	const [localSelection, setLocalSelection] = useState<string | null>(null);
	const [localLineageFocus, setLocalLineageFocus] = useState(false);
	useEffect(() => { callbacks.current = props; });
	useEffect(() => {
		const canvas = canvasRef.current, container = containerRef.current;
		if (!canvas || !container) return;
		let viewer: GraphSpace3DView | null = null;
		let notified = false;
		const fail = () => {
			if (notified) return;
			notified = true; setUnavailable(true); callbacks.current.onUnavailable?.();
		};
		try {
			viewer = new GraphSpace3DView(canvas, container, {
				onSelect: (id, anchor) => { setLocalSelection(id); callbacks.current.onSelect(id, anchor); },
				onContext: (id, anchor) => callbacks.current.onContext?.(id, anchor),
				onStageClick: () => { setLocalSelection(null); callbacks.current.onStageClick(); },
				onUnavailable: fail,
			});
			viewerRef.current = viewer;
		} catch { fail(); }
		return () => { viewerRef.current = null; viewer?.dispose(); };
	}, []);
	useEffect(() => {
		try { viewerRef.current?.setData(props.nodes, props.edges, props.visibleIds, props.dark); }
		catch { setUnavailable(true); props.onUnavailable?.(); }
	}, [props.nodes, props.edges, props.visibleIds, props.dark, props.onUnavailable]);
	const selected = props.selectedId === undefined ? localSelection : props.selectedId;
	const activeLineageFocus = props.lineageFocus === undefined ? localLineageFocus : props.lineageFocus;
	useEffect(() => { viewerRef.current?.setEmphasis(selected, props.highlightedIds, activeLineageFocus); }, [selected, props.highlightedIds, activeLineageFocus, props.nodes, props.visibleIds]);
	const pickable = props.nodes.filter((node) => props.visibleIds.has(node.id) && !isJunction(node.id) && Number.isFinite(node.x) && Number.isFinite(node.y));
	const value = pickable.some((node) => node.id === selected) ? selected! : "";
	return (
		<div ref={containerRef} className="relative h-full w-full overflow-hidden bg-background" data-testid="graph-space-3d">
			<canvas ref={canvasRef} data-testid="graph-space-3d-canvas" tabIndex={unavailable ? -1 : 0} role="application" aria-label={copy.graph} aria-describedby={helpId}
				className="block h-full w-full touch-none focus-visible:outline-offset-[-3px]" style={{ cursor: "grab", visibility: unavailable ? "hidden" : undefined }} />
			<p id={helpId} className="sr-only">{copy.help}</p>
			{unavailable ? <p role="status" className="absolute inset-4 flex items-center justify-center text-center text-sm text-muted-foreground">{copy.unavailable}</p>
				: pickable.length === 0 ? <p role="status" className="pointer-events-none absolute inset-4 flex items-center justify-center text-sm text-muted-foreground">{copy.empty}</p> : null}
			{!unavailable && pickable.length > 0 && <div className="lh-no-drag absolute bottom-52 left-3 right-3 flex w-fit sm:bottom-36 max-w-[calc(100%-1.5rem)] items-center gap-1 rounded-md border bg-background p-1">
				<button type="button" data-testid="graph-space-3d-fit" className="lh-icon-button min-h-11 min-w-11" style={{ minHeight: 44, minWidth: 44 }} aria-label={copy.fit} title={copy.fit} onClick={() => viewerRef.current?.fit()}>
					<Maximize2Icon className="size-4" aria-hidden="true" />
				</button>
				<button type="button" data-testid="graph-space-3d-zoomout" className="lh-icon-button min-h-11 min-w-11" style={{ minHeight: 44, minWidth: 44 }} aria-label={copy.zoomOut} title={copy.zoomOut} onClick={() => viewerRef.current?.zoom(1.22)}>
					<MinusIcon className="size-4" aria-hidden="true" />
				</button>
				<button type="button" data-testid="graph-space-3d-zoomin" className="lh-icon-button min-h-11 min-w-11" style={{ minHeight: 44, minWidth: 44 }} aria-label={copy.zoomIn} title={copy.zoomIn} onClick={() => viewerRef.current?.zoom(0.82)}>
					<PlusIcon className="size-4" aria-hidden="true" />
				</button>
				{value && (
					<button
						type="button"
						data-testid="graph-space-3d-lineage"
						aria-pressed={activeLineageFocus}
						className={`lh-icon-button min-h-11 min-w-11 ${activeLineageFocus ? "bg-accent text-primary" : ""}`}
						style={{ minHeight: 44, minWidth: 44 }}
						aria-label={copy.lineage}
						title={copy.lineage}
						onClick={() => setLocalLineageFocus((prev) => !prev)}
					>
						<GitForkIcon className="size-4" aria-hidden="true" />
					</button>
				)}
				<select data-testid="graph-space-3d-node-picker" aria-label={copy.node} value={value} className="lh-field min-h-11 min-w-0 max-w-40 flex-1 text-xs" style={{ minHeight: 44 }} onChange={(event) => {
					if (event.target.value) viewerRef.current?.selectNode(event.target.value);
				}}>
					<option value="" disabled>{copy.node} ({pickable.length})</option>
					{pickable.map((node) => <option key={node.id} value={node.id}>{node.label} · {copy[node.memory]}</option>)}
				</select>
			</div>}
		</div>
	);
}
