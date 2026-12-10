import * as THREE from "three";
import CameraControls from "camera-controls";
import { GRAPH_STAGE, graphStarFlags } from "../src/core/graph-star-kernel.ts";
import { sampleSpaceTerrain, SPACE_HEIGHT, TERRAIN_SIZE, terrainExtent, type SpaceChain, type SpaceGeometry, type SpaceInk, type SpaceShape } from "../src/core/graph-space-kernel.ts";
import type { NodeLearnState, TerrainMemoryBand } from "../src/core/graph-terrain.ts";
import { computeGraphSpaceLineage } from "./graph-space-3d";
import { lineFragment, lineVertex, pointFragment, pointVertex, washFragment, washVertex } from "./graph-space-shaders";

CameraControls.install({ THREE });

export type SpacePaint = {
	selected: string | null;
	visible: ReadonlySet<string>;
	highlighted: ReadonlySet<string>;
	active: ReadonlySet<string>;
	states: ReadonlyMap<string, NodeLearnState>;
	memory: ReadonlyMap<string, TerrainMemoryBand>;
	weakPremises: ReadonlySet<string>;
	activity: Readonly<Record<string, number>>;
	births: ReadonlyMap<string, number>;
	sources: ReadonlyMap<string, string>;
	chains: readonly SpaceChain[];
	at: number;
	beat: { at: number; began: number; duration: number; nodeIds: ReadonlySet<string> } | null;
	ink: SpaceInk;
	analogies: boolean;
	dark: boolean;
};

type Point2 = { x: number; y: number };
type LabelBox = { x: number; y: number; w: number; h: number };
export type SpaceCamera = { position: [number, number, number]; target: [number, number, number] };
type Callbacks = { select: (id: string | null) => void; context: (id: string, point: Point2) => void; lift: () => void; ready: () => void; lost: () => void; area: (ids: string[]) => void };

const palette = (dark: boolean) => dark ? {
	paper: "#242620", ridge: "#9aa99a", fogInk: "#858f86", bridge: "#9bbde1", financeInk: "#76b0d0", edge: "#9cb6a1",
	green: "#78b481", rust: "#de906d", amber: "#efbd72", gold: "#ddc481", selectInk: "#efa7e4",
	stage: ["#879187", "#a3afa4", "#8bb8a9", "#92ba87", "#b8d6a0"], text: "#e2ebd6",
	memory: { unpracticed: "#a1a29a", forgotten: "#d5876b", due: "#dbab66", stable: "#b5cb94", fading: "#a4b3bb" },
} : {
	paper: "#f4f6ee", ridge: "#5d7467", fogInk: "#85968c", bridge: "#3e74a6", financeInk: "#387ea4", edge: "#4b6b58",
	green: "#397444", rust: "#9e502c", amber: "#a95610", gold: "#987022", selectInk: "#852781",
	stage: ["#87958a", "#8b9b90", "#396859", "#568347", "#235524"], text: "#263f2d",
	memory: { unpracticed: "#7b867c", forgotten: "#a6503b", due: "#aa671f", stable: "#415f3b", fading: "#526b7b" },
};

const clamp = (value: number, low = 0, high = 1) => Math.max(low, Math.min(high, value));
const ease = (value: number) => value * value * (3 - 2 * value);
const DAY = 86_400_000;
const BRIDGE_STEPS = 24;
const UP = new THREE.Vector3(0, 1, 0);
const ANGLE = { flat: 0.0001, mountain: 1.02, stars: 1.10 } as const;
const COLOR_KEYS = ["rust", "amber", "gold", "selectInk", "green", "fogInk", "ridge", "financeInk"] as const;

function sourceHue(id: string) {
	let hash = 2166136261;
	for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
	return (hash >>> 0) / 4294967296;
}

function texture(data: Float32Array) {
	const result = new THREE.DataTexture(data, TERRAIN_SIZE, TERRAIN_SIZE, THREE.RGBAFormat, THREE.FloatType);
	result.needsUpdate = true;
	return result;
}

function attr(geometry: THREE.BufferGeometry, name: string, data: Float32Array, size: number, dynamic = false) {
	const attribute = new THREE.BufferAttribute(data, size);
	if (dynamic) attribute.setUsage(THREE.DynamicDrawUsage);
	geometry.setAttribute(name, attribute);
}

export class PaperGraphSpace {
	private renderer: THREE.WebGLRenderer;
	private camera = new THREE.PerspectiveCamera(46, 1, 0.8, 8500);
	private controls: CameraControls;
	private scene = new THREE.Scene();
	private context: CanvasRenderingContext2D;
	private observer: ResizeObserver;
	private frame = 0;
	private lastFrame = 0;
	private dirty = true;
	private width = 1;
	private height = 1;
	private geometry?: SpaceGeometry;
	private points: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>;
	private lines: THREE.LineSegments<THREE.BufferGeometry, THREE.ShaderMaterial>;
	private wash: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
	private compiling: Promise<void>;
	private shadersReady = false;
	private disposed = false;
	private drawCalls = -1;
	private labelCount = -1;
	private lineOffsets: number[] = [];
	private paint?: SpacePaint;
	private pointIndex = new Map<string, number>();
	private labelOrder: SpaceGeometry["labels"] = [];
	private labelQueue: SpaceGeometry["labels"] = [];
	private regionDetails = new Map<number, { count: number; maximum: number; peak: number }>();
	private peaks = new Set<number>();
	private labelBoxes: LabelBox[] = Array.from({ length: 40 }, () => ({ x: 0, y: 0, w: 0, h: 0 }));
	private cone = new Set<string>();
	private near = new Set<string>();
	private selectedPlate = new Set<string>();
	private focusedSegments: { from: number; to: number; broken: boolean }[] = [];
	private projection = new THREE.Matrix4();
	private position = new THREE.Vector3();
	private target = new THREE.Vector3();
	private ray = new THREE.Vector3();
	private poseBefore?: { camera: THREE.Vector3; target: THREE.Vector3 };
	private lastSelected: string | null = null;
	private initialCamera?: SpaceCamera;
	private press?: { x: number; y: number; button: number; pointer: number };
	private area?: { from: Point2; to: Point2; pointer: number };
	private hovered = -1;
	private motion?: { began: number; from: number; to: number };
	private fieldBegan = 0;
	private emptyField = texture(new Float32Array(TERRAIN_SIZE * TERRAIN_SIZE * 4));
	private priorField = this.emptyField;
	private nextField = this.emptyField;
	private fittedDistance = 900;
	private datum = Infinity;
	private flight?: { began: number; from: THREE.Vector3; to: THREE.Vector3; distance: number; endDistance: number; direction: THREE.Vector3 };
	private textMeasure = new Map<string, number>();
	private inset = document.createElement("canvas");
	private uniforms = {
		fieldPrevious: { value: this.emptyField }, fieldCurrent: { value: this.emptyField }, fieldExtent: { value: new THREE.Vector2(1, 1) },
		fieldMix: { value: 1 }, ground: { value: 0 }, lift: { value: 0 }, cursor: { value: 0 }, growthBeat: { value: -1 },
		detail: { value: 0 }, pixelRatio: { value: 1 }, viewport: { value: new THREE.Vector2(1, 1) },
		rust: { value: new THREE.Color() }, amber: { value: new THREE.Color() }, gold: { value: new THREE.Color() }, selectInk: { value: new THREE.Color() },
		green: { value: new THREE.Color() }, fogInk: { value: new THREE.Color() }, ridge: { value: new THREE.Color() },
		financeInk: { value: new THREE.Color() },
	};

	constructor(private host: HTMLElement, private labels: HTMLCanvasElement, private shape: SpaceShape, private callbacks: Callbacks, initialCamera?: SpaceCamera) {
		this.initialCamera = initialCamera;
		const context = labels.getContext("2d");
		if (!context) throw new Error("Canvas 2D unavailable");
		this.context = context;
		this.inset.width = 280; this.inset.height = 170;
		this.uniforms.ground.value = Number(shape !== "stars");
		this.uniforms.lift.value = Number(shape !== "flat");
		this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: "high-performance" });
		const linearField = this.renderer.extensions.has("OES_texture_float_linear");
		if (linearField) this.emptyField.minFilter = this.emptyField.magFilter = THREE.LinearFilter;
		const material = (vertexShader: string, fragmentShader: string) => new THREE.ShaderMaterial({
			uniforms: this.uniforms, vertexShader, fragmentShader, transparent: true, depthWrite: false,
			defines: linearField ? { FIELD_LINEAR: 1 } : {},
		});
		this.points = new THREE.Points(new THREE.BufferGeometry(), material(pointVertex, pointFragment));
		this.lines = new THREE.LineSegments(new THREE.BufferGeometry(), material(lineVertex, lineFragment));
		this.wash = new THREE.Mesh(new THREE.BufferGeometry(), material(washVertex, washFragment));
		this.points.frustumCulled = this.lines.frustumCulled = this.wash.frustumCulled = false;
		this.points.renderOrder = 2;
		this.lines.renderOrder = 1;
		this.wash.material.side = THREE.DoubleSide;
		this.wash.material.forceSinglePass = true;
		this.scene.add(this.wash, this.lines, this.points);
		this.compiling = this.renderer.compileAsync(this.scene, this.camera).then(() => {
			this.shadersReady = true;
			if (!this.disposed) this.requestFrame();
		});
		const canvas = this.renderer.domElement;
		canvas.className = "absolute inset-0 block h-full w-full touch-none outline-none";
		canvas.tabIndex = 0;
		canvas.setAttribute("aria-label", "知识图谱。滚轮缩放，拖动平移，右键拖动旋转，按 Home 看全图");
		host.prepend(canvas);
		this.controls = new CameraControls(this.camera, canvas);
		const action = CameraControls.ACTION;
		this.controls.mouseButtons.left = action.TRUCK;
		this.controls.mouseButtons.right = action.ROTATE;
		this.controls.mouseButtons.wheel = action.DOLLY;
		this.controls.touches.one = action.TOUCH_TRUCK;
		this.controls.touches.two = action.TOUCH_DOLLY_ROTATE;
		this.controls.dollyToCursor = true;
		this.controls.smoothTime = 0.19;
		this.controls.draggingSmoothTime = 0.065;
		this.controls.maxPolarAngle = 1.44;
		this.controls.minDistance = 12;
		this.controls.maxDistance = 6100;
		for (const event of ["control", "transitionstart", "wake"] as const) this.controls.addEventListener(event, this.requestFrame);
		canvas.addEventListener("pointerdown", this.onDown, true);
		canvas.addEventListener("pointermove", this.onMove);
		canvas.addEventListener("pointerleave", this.onLeave);
		canvas.addEventListener("pointerup", this.onUp);
		canvas.addEventListener("pointercancel", this.onLeave);
		canvas.addEventListener("contextmenu", (event) => event.preventDefault());
		canvas.addEventListener("wheel", this.stopFlight, { passive: true });
		canvas.addEventListener("keydown", this.onKey);
		canvas.addEventListener("webglcontextlost", this.callbacks.lost);
		this.observer = new ResizeObserver(this.resize);
		this.observer.observe(host);
		this.resize();
	}

	private resize = () => {
		this.width = Math.max(1, this.host.clientWidth);
		this.height = Math.max(1, this.host.clientHeight);
		const dpr = Math.min(window.devicePixelRatio || 1, 1.6);
		this.uniforms.pixelRatio.value = dpr;
		this.uniforms.viewport.value.set(this.width, this.height);
		this.camera.aspect = this.width / this.height;
		this.camera.updateProjectionMatrix();
		this.renderer.setPixelRatio(dpr);
		this.renderer.setSize(this.width, this.height, false);
		this.labels.width = Math.round(this.width * dpr);
		this.labels.height = Math.round(this.height * dpr);
		this.context.setTransform(dpr, 0, 0, dpr, 0, 0);
		this.requestFrame();
	};

	setGeometry(g: SpaceGeometry) {
		const first = !this.geometry;
		this.geometry = g;
		this.pointIndex = new Map(g.ids.map((id, i) => [id, i]));
		this.labelOrder = g.labels.slice().sort((a, b) => (g.importance[b.point] ?? 0) - (g.importance[a.point] ?? 0) || b.count - a.count);
		this.regionDetails.clear();
		this.uniforms.fieldExtent.value.set(terrainExtent(g.width), terrainExtent(g.depth));
		const points = new THREE.BufferGeometry();
		attr(points, "position", g.positions, 3);
		attr(points, "parentPoint", g.parents, 3);
		attr(points, "shapeData", new Float32Array(g.ids.length * 4), 4, true);
		attr(points, "stateData", new Float32Array(g.ids.length * 4), 4, true);
		attr(points, "inkColor", new Float32Array(g.ids.length * 3), 3, true);
		this.points.geometry.dispose();
		this.points.geometry = points;
		this.setLineGeometry();
		const wash = new THREE.BufferGeometry();
		attr(wash, "position", g.washes, 3);
		this.wash.geometry.dispose();
		this.wash.geometry = wash;
		this.datum = Infinity;
		this.fittedDistance = Math.max(g.depth, g.width / Math.max(this.camera.aspect, 0.45)) / (2 * Math.tan(THREE.MathUtils.degToRad(23))) * 1.20;
		if (first && this.initialCamera) {
			this.lastSelected = this.paint?.selected ?? null;
			void this.controls.setLookAt(...this.initialCamera.position, ...this.initialCamera.target, false);
		} else if (first) this.reset(false);
		if (this.paint) { this.setPaint(this.paint); this.paintInset(); }
		this.requestFrame();
	}

	private setLineGeometry() {
		const g = this.geometry!, lines = this.lines!;
		const line = new THREE.BufferGeometry();
		let segmentCount = 0;
		this.lineOffsets = g.edges.map(({ kind }) => {
			const index = segmentCount;
			segmentCount += kind === "bridge" ? BRIDGE_STEPS : 1;
			return index;
		});
		this.lineOffsets.push(segmentCount);
		const ridgeStart = segmentCount * 2;
		const vertices = ridgeStart + g.ridges.length / 3;
		const position = new Float32Array(vertices * 3), opposite = new Float32Array(vertices * 3), ends = new Float32Array(vertices);
		const setSegment = (i: number, a: ArrayLike<number>, b: ArrayLike<number>, start = 0, end = 1) => {
			position.set(a, i * 6); position.set(b, i * 6 + 3);
			opposite.set(b, i * 6); opposite.set(a, i * 6 + 3);
			ends[i * 2] = start; ends[i * 2 + 1] = end;
		};
		for (const [i, { from, to, kind }] of g.edges.entries()) {
			const a = g.positions.subarray(from * 3, from * 3 + 3), b = g.positions.subarray(to * 3, to * 3 + 3);
			const offset = this.lineOffsets[i]!;
			if (kind !== "bridge") { setSegment(offset, a, b); continue; }
			const span = Math.hypot(a[0]! - b[0]!, a[2]! - b[2]!);
			const point = (t: number) => [
				THREE.MathUtils.lerp(a[0]!, b[0]!, t),
				THREE.MathUtils.lerp(a[1]!, b[1]!, t) + 0.17 * span * Math.sin(Math.PI * t),
				THREE.MathUtils.lerp(a[2]!, b[2]!, t),
			];
			for (let step = 0; step < BRIDGE_STEPS; step++) {
				const start = step / BRIDGE_STEPS, end = (step + 1) / BRIDGE_STEPS;
				setSegment(offset + step, point(start), point(end), start * span, end * span);
			}
		}
		position.set(g.ridges, ridgeStart * 3);
		attr(line, "position", position, 3); attr(line, "otherEnd", opposite, 3); attr(line, "endpoint", ends, 1);
		const styles = new Float32Array(vertices * 4);
		for (let i = ridgeStart; i < vertices; i++) styles[i * 4 + 2] = 3;
		attr(line, "lineColor", new Float32Array(vertices * 3), 3, true); attr(line, "edgeData", styles, 4, true);
		const previous = lines.geometry;
		lines.geometry = line;
		previous.dispose();
	}

	setPaint(paint: SpacePaint) {
		const previous = this.paint;
		this.paint = paint;
		const g = this.geometry;
		if (!g || !this.points || !this.lines) return;
		const ink = palette(paint.dark);
		for (const key of COLOR_KEYS) this.uniforms[key].value.set(ink[key]).convertLinearToSRGB();
		this.renderer.setClearColor(ink.paper);
		const chains = new Map(paint.chains.map((chain) => [chain.id, chain]));
		const broken = new Set(paint.chains.filter(({ conclusion, premises }) => paint.states.get(conclusion)?.stage === "lit" &&
			premises.some((id) => paint.weakPremises.has(id))).map(({ id }) => id));
		this.cone = paint.selected ? computeGraphSpaceLineage(paint.selected, g.edges.flatMap(({ from, to, id }) =>
			chains.has(id) ? [{ from: g.ids[from]!, to: g.ids[to]! }] : [])) : new Set();
		this.near = new Set(paint.selected ? paint.chains.flatMap(({ conclusion, premises }) =>
			conclusion === paint.selected || premises.includes(paint.selected!) ? [conclusion, ...premises] : []) : []);
		const selectedIndex = paint.selected ? this.pointIndex.get(paint.selected) : undefined;
		const selectedPlate = selectedIndex === undefined ? undefined : this.labelOrder.find(({ kind, members }) => kind === "plate" && members?.includes(selectedIndex));
		this.selectedPlate = new Set(selectedPlate?.members?.map(i => g.ids[i]!));
		this.focusedSegments = [];
		if (previous?.active !== paint.active || !this.regionDetails.size) {
			this.regionDetails.clear();
			for (const label of this.labelOrder) {
				if (!label.members) continue;
				let count = 0, maximum = -1, peak = label.point;
				for (const i of label.members) {
					if (!paint.active.has(g.ids[i]!)) continue;
					count++;
					if (g.levels[i]! > maximum) { maximum = g.levels[i]!; peak = i; }
				}
				if (count) this.regionDetails.set(label.point, { count, maximum, peak });
			}
			const highPlates = this.labelOrder.filter(({ kind, point }) => kind === "plate" && (this.regionDetails.get(point)?.count ?? 0) >= 6)
				.sort((a, b) => this.regionDetails.get(b.point)!.maximum - this.regionDetails.get(a.point)!.maximum);
			this.peaks = new Set(highPlates.slice(0, 3).map(({ point }) => point));
		}
		const importantLabels: SpaceGeometry["labels"] = [], remainingLabels: SpaceGeometry["labels"] = [];
		for (const label of this.labelOrder) {
			(label.kind === "continent" || this.peaks.has(label.point) || this.near.has(label.id) ? importantLabels : remainingLabels).push(label);
		}
		this.labelQueue = importantLabels.concat(remainingLabels);
		const shape = this.points.geometry.getAttribute("shapeData");
		const states = this.points.geometry.getAttribute("stateData");
		const colors = this.points.geometry.getAttribute("inkColor");
		const lineColors = this.lines.geometry.getAttribute("lineColor");
		const lineData = this.lines.geometry.getAttribute("edgeData");
		const regions = new Map(g.labels.filter(({ kind }) => kind !== "node").map((label) => [label.point, label]));
		const color = new THREE.Color();
		if (!Number.isFinite(this.datum)) {
			for (const birth of paint.births.values()) this.datum = Math.min(this.datum, birth);
			if (!Number.isFinite(this.datum)) this.datum = paint.at;
		}
		this.uniforms.cursor.value = (paint.at - this.datum + 0.01) / DAY;
		const weight = (id: string) => !paint.selected || this.cone.has(id) ? 1 : this.near.has(id) ? 0.90 : this.selectedPlate.has(id) ? 0.80 : 0.32;
		const growthColor = new THREE.Color(ink.selectInk);
		for (const [i, id] of g.ids.entries()) {
			const node = i < g.importance.length, region = regions.get(i);
			const learn = paint.states.get(id);
			const stage = learn ? GRAPH_STAGE[learn.stage] : 0;
			const birth = paint.births.get(id) ?? this.datum;
			const grows = paint.beat?.nodeIds.has(id);
			const flags = learn ? graphStarFlags(learn.dueRing, learn.masteredGold, learn.struggling, false) : 0;
			const priority = id === paint.selected ? 2 : paint.highlighted.has(id) || !node && !region && this.cone.has(id) ? 1 : 0;
			const onMap = node ? paint.active.has(id) : (region?.kind === "plate" && paint.active.size === g.importance.length) || chains.has(id);
			const visibility = paint.visible.has(id) || priority || this.cone.has(id) || (!node && onMap) ? 1 : 0.17;
			const opacity = (learn ? learn.stage === "fog" ? 0.58 : 0.86 + learn.brightness * 0.14 : 0.82) * visibility * weight(id);
			if (paint.ink === "source" && node && paint.sources.has(id)) color.setHSL(sourceHue(paint.sources.get(id)!), 0.40, paint.dark ? 0.67 : 0.32, THREE.SRGBColorSpace);
			else if (paint.ink === "memory" && node) color.set(ink.memory[paint.memory.get(id) ?? "unpracticed"]);
			else if (paint.ink === "growth" && node) color.set(ink.stage[1]!).lerp(growthColor, clamp(1 - (paint.at - Math.max(birth, paint.activity[id] ?? birth)) / (30 * DAY)));
			else color.set(priority && !node ? ink.selectInk : ink.stage[stage]!);
			color.convertLinearToSRGB();
			colors.setXYZ(i, color.r, color.g, color.b);
			shape.setXYZW(i, g.importance[i] ?? region?.count ?? 0, node ? 0 : region ? 2 : 1,
				((grows ? paint.beat!.at : birth) - this.datum) / DAY, grows ? g.levels[i]! : -1000);
			states.setXYZW(i, stage, flags, opacity * Number(onMap), priority);
		}
		for (const [i, edge] of g.edges.entries()) {
			const from = g.ids[edge.from]!, to = g.ids[edge.to]!;
			const bridge = edge.kind === "bridge", bundle = edge.kind === "bundle";
			const chain = chains.get(edge.id);
			const available = bundle ? paint.active.size === g.importance.length : bridge ? paint.analogies && paint.active.has(from) && paint.active.has(to) : !!chain;
			const illuminated = chain && paint.states.get(chain.conclusion)?.stage === "lit" && chain.premises.every((id) => paint.states.get(id)?.stage === "lit");
			const focused = !!paint.selected && this.cone.has(from) && this.cone.has(to);
			const immediate = !!chain && !!paint.selected && (chain.conclusion === paint.selected || chain.premises.includes(paint.selected));
			const matched = !chain || chain.premises.every((id) => paint.visible.has(id)) && paint.visible.has(chain.conclusion);
			const opacity = focused ? immediate ? 1 : 0.68 : bridge ? 0.84 : bundle ? clamp(0.14 + Math.log1p(edge.strength) * 0.09, 0.14, 0.49) : illuminated ? 0.65 : 0.43;
			if (available && immediate) this.focusedSegments.push({ from: edge.from, to: edge.to, broken: broken.has(edge.id) });
			color.set(bridge ? ink.bridge : focused ? ink.selectInk : ink.edge).convertLinearToSRGB();
			for (let vertex = this.lineOffsets[i]! * 2; vertex < this.lineOffsets[i + 1]! * 2; vertex++) {
				lineColors.setXYZ(vertex, color.r, color.g, color.b);
				lineData.setXYZW(vertex, Number(available) * opacity * Math.min(weight(from), weight(to)) * (matched || focused ? 1 : 0.23),
					Number(bridge || broken.has(edge.id)), bundle ? 2 : bridge ? 1 : 0, focused ? 0.75 : illuminated ? 0.18 : 0);
			}
		}
		shape.needsUpdate = states.needsUpdate = colors.needsUpdate = lineColors.needsUpdate = lineData.needsUpdate = true;
		if (!previous || previous.active !== paint.active || previous.dark !== paint.dark) this.paintInset();
		if (paint.selected !== this.lastSelected) {
			this.lastSelected = paint.selected;
			if (paint.selected) this.flyTo(paint.selected);
		}
		this.requestFrame();
	}

	setTerrain(data: Float32Array) {
		if (this.priorField !== this.emptyField) this.priorField.dispose();
		this.priorField = this.nextField;
		this.nextField = texture(data);
		this.nextField.minFilter = this.emptyField.minFilter;
		this.nextField.magFilter = this.emptyField.magFilter;
		this.uniforms.fieldPrevious.value = this.priorField;
		this.uniforms.fieldCurrent.value = this.nextField;
		this.fieldBegan = performance.now();
		this.requestFrame();
	}

	setShape(shape: SpaceShape) {
		if (shape === this.shape) return;
		this.shape = shape;
		this.flight = undefined;
		this.motion = { began: performance.now(), from: this.uniforms.ground.value, to: Number(shape !== "stars") };
		void this.controls.rotateTo(shape === "flat" ? 0.0001 : this.controls.azimuthAngle, ANGLE[shape], true);
		this.requestFrame();
	}

	private place(i: number, output: THREE.Vector3) {
		const g = this.geometry!, offset = i * 3;
		output.fromArray(g.positions, offset);
		if (this.paint?.beat?.nodeIds.has(g.ids[i]!) && this.uniforms.growthBeat.value >= 0) {
			const grow = ease(clamp((this.uniforms.growthBeat.value - g.levels[i]! * 0.047) / 0.19));
			output.x = THREE.MathUtils.lerp(g.parents[offset]!, output.x, grow);
			output.y = THREE.MathUtils.lerp(g.parents[offset + 1]!, output.y, grow);
			output.z = THREE.MathUtils.lerp(g.parents[offset + 2]!, output.z, grow);
		}
		const ground = this.uniforms.ground.value;
		if (ground > 0) {
			const extent = this.uniforms.fieldExtent.value;
			const current = sampleSpaceTerrain(this.nextField.image.data as Float32Array, extent.x, extent.y, output.x, output.z);
			const previous = this.uniforms.fieldMix.value < 1 ? sampleSpaceTerrain(this.priorField.image.data as Float32Array, extent.x, extent.y, output.x, output.z) : current;
			output.y = THREE.MathUtils.lerp(output.y, THREE.MathUtils.lerp(previous, current, this.uniforms.fieldMix.value) * this.uniforms.lift.value, ground);
		}
		output.y += 2;
		return output;
	}

	private project(i: number) {
		const p = this.place(i, this.position).applyMatrix4(this.projection);
		p.x = (p.x + 1) * this.width / 2;
		p.y = (1 - p.y) * this.height / 2;
		return p;
	}

	private pick(x: number, y: number) {
		if (!this.geometry || !this.paint) return -1;
		let index = -1, best = 11 ** 2, depth = 1;
		for (let i = 0; i < this.geometry.importance.length; i++) {
			const id = this.geometry.ids[i]!;
			if (!this.paint.active.has(id)) continue;
			const p = this.project(i);
			const distance = (p.x - x) ** 2 + (p.y - y) ** 2 + (this.paint.visible.has(id) ? 0 : 10);
			if (p.z < -1 || p.z > 1 || distance > best + 0.5) continue;
			if (distance < best - 0.5 || p.z < depth) { index = i; best = distance; depth = p.z; }
		}
		return index;
	}

	private relative(event: MouseEvent) {
		const box = this.host.getBoundingClientRect();
		return { x: (event.clientX - box.left) * this.width / box.width, y: (event.clientY - box.top) * this.height / box.height };
	}

	private groundPoint(x: number, y: number, target: THREE.Vector3) {
		const ray = this.ray.set(x / this.width * 2 - 1, 1 - y / this.height * 2, 0.5).unproject(this.camera).sub(this.camera.position);
		const t = -this.camera.position.y / ray.y;
		if (t < 0 || Math.abs(ray.y) < 0.0001) return false;
		target.copy(this.camera.position).addScaledVector(ray, t);
		return true;
	}

	private stopFlight = () => { this.flight = undefined; };
	private onDown = (event: PointerEvent) => {
		this.stopFlight();
		const { x, y } = this.relative(event);
		if (event.button === 0 && event.shiftKey && this.shape === "mountain") {
			event.stopImmediatePropagation();
			this.area = { from: { x, y }, to: { x, y }, pointer: event.pointerId };
			this.renderer.domElement.setPointerCapture(event.pointerId);
			this.requestFrame();
			return;
		}
		this.press = { x, y, button: event.button, pointer: event.pointerId };
		if (event.button === 2 || event.pointerType === "touch" && !event.isPrimary) {
			const point = this.pick(x, y);
			if (point >= 0) this.place(point, this.target);
			if (point >= 0 || this.groundPoint(x, y, this.target)) this.controls.setOrbitPoint(this.target.x, this.target.y, this.target.z);
		}
	};
	private onMove = (event: PointerEvent) => {
		if (this.area?.pointer === event.pointerId) {
			this.area.to = this.relative(event);
			this.requestFrame();
			return;
		}
		if (event.buttons || event.pointerType === "touch") return;
		const { x, y } = this.relative(event);
		const hit = this.pick(x, y);
		if (hit === this.hovered) return;
		this.hovered = hit;
		this.renderer.domElement.style.cursor = hit >= 0 ? "pointer" : "grab";
		this.requestFrame();
	};
	private onLeave = () => { this.hovered = -1; this.press = undefined; this.area = undefined; this.requestFrame(); };
	private onUp = (event: PointerEvent) => {
		if (this.area?.pointer === event.pointerId && this.geometry && this.paint) {
			const { from } = this.area, to = this.relative(event);
			this.area = undefined;
			const selected: string[] = [];
			for (let i = 0; i < this.geometry.importance.length; i++) {
				const id = this.geometry.ids[i]!;
				if (!this.paint.active.has(id) || !this.paint.visible.has(id)) continue;
				const p = this.project(i);
				if (p.z >= -1 && p.z <= 1 && p.x >= Math.min(from.x, to.x) && p.x <= Math.max(from.x, to.x)
					&& p.y >= Math.min(from.y, to.y) && p.y <= Math.max(from.y, to.y)) selected.push(id);
			}
			this.callbacks.area(selected);
			this.requestFrame();
			return;
		}
		const press = this.press;
		this.press = undefined;
		const { x, y } = this.relative(event);
		if (!press || press.pointer !== event.pointerId || Math.hypot(press.x - x, press.y - y) > 5) return;
		const i = this.pick(x, y);
		const id = i < 0 ? null : this.geometry!.ids[i]!;
		if (press.button === 0) this.callbacks.select(id);
		else if (press.button === 2 && id) this.callbacks.context(id, { x, y });
	};
	private onKey = (event: KeyboardEvent) => {
		if (event.key === "Home") { event.preventDefault(); this.reset(); }
		if (event.key === "Backspace" && this.poseBefore) { event.preventDefault(); this.goBack(); }
		if (event.key === "+" || event.key === "=") this.zoom(true);
		if (event.key === "-") this.zoom(false);
	};

	zoom(closer: boolean) {
		this.stopFlight();
		void this.controls.dollyTo(this.controls.distance * (closer ? 0.69 : 1.45), true);
		this.requestFrame();
	}

	reset(animate = true) {
		this.stopFlight();
		const p = new THREE.Vector3().setFromSphericalCoords(this.fittedDistance, ANGLE[this.shape], this.shape === "flat" ? 0.0001 : 0.26);
		const y = this.shape === "flat" ? 0 : SPACE_HEIGHT * 0.21;
		void this.controls.setLookAt(p.x, p.y + y, p.z, 0, y, 0, animate);
		this.requestFrame();
	}

	goBack() {
		if (!this.poseBefore) return;
		this.stopFlight();
		const { camera, target } = this.poseBefore;
		void this.controls.setLookAt(camera.x, camera.y, camera.z, target.x, target.y, target.z, true);
		this.poseBefore = undefined;
		this.requestFrame();
	}

	flyTo(id: string) {
		const index = this.pointIndex.get(id);
		if (index === undefined) return;
		const from = this.controls.getTarget(new THREE.Vector3(), false);
		const camera = this.controls.getPosition(new THREE.Vector3(), false);
		this.poseBefore = { camera: camera.clone(), target: from.clone() };
		const center = this.place(index, new THREE.Vector3());
		const bounds = new THREE.Box3().setFromPoints([center]);
		let radius = 0;
		for (const other of this.cone) {
			const i = this.pointIndex.get(other);
			if (i === undefined) continue;
			const point = this.place(i, this.position);
			bounds.expandByPoint(point);
			radius = Math.max(radius, point.distanceTo(center));
		}
		const to = center.lerp(bounds.getCenter(new THREE.Vector3()), 0.48);
		const distance = camera.distanceTo(from);
		const direction = camera.sub(from).normalize();
		const endDistance = clamp(radius * 2.75 + 50, 72, this.fittedDistance * 0.92);
		const right = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), direction).normalize();
		if (this.width > 700) to.addScaledVector(right, endDistance * 0.14);
		this.flight = { began: performance.now(), from, to, direction, distance, endDistance };
		this.requestFrame();
	}

	private requestFrame = () => {
		this.dirty = true;
		if (!this.frame) this.frame = requestAnimationFrame(this.draw);
	};

	private draw = (now: number) => {
		this.frame = 0;
		if (!this.geometry || !this.shadersReady) return;
		const delta = this.lastFrame ? Math.min((now - this.lastFrame) / 1000, 0.035) : 1 / 60;
		this.lastFrame = now;
		const changed = this.dirty;
		this.dirty = false;
		const flight = this.flight;
		if (flight) {
			const progress = clamp((now - flight.began) / 790), t = ease(progress);
			const target = this.target.copy(flight.from).lerp(flight.to, t);
			const distance = THREE.MathUtils.lerp(flight.distance, flight.endDistance, t) + Math.sin(Math.PI * progress) * flight.from.distanceTo(flight.to) * 0.39;
			const camera = this.position.copy(flight.direction).multiplyScalar(distance).add(target);
			void this.controls.setLookAt(camera.x, camera.y, camera.z, target.x, target.y, target.z, false);
			if (progress === 1) this.flight = undefined;
		}
		const moving = this.controls.update(delta);
		const motion = this.motion;
		if (motion) {
			const t = clamp((now - motion.began) / 560);
			this.uniforms.ground.value = THREE.MathUtils.lerp(motion.from, motion.to, ease(t));
			if (t === 1) this.motion = undefined;
		}
		const target = this.controls.getTarget(this.position, false);
		const polar = this.target.subVectors(this.camera.position, target).angleTo(UP);
		this.uniforms.lift.value = ease(clamp(polar / 0.82));
		if (this.shape === "flat" && polar > 0.14 && !motion) {
			this.shape = "mountain";
			this.callbacks.lift();
		}
		const fieldMix = clamp((now - this.fieldBegan) / 290);
		this.uniforms.fieldMix.value = ease(fieldMix);
		const beat = this.paint?.beat;
		this.uniforms.growthBeat.value = beat ? clamp((now - beat.began) / beat.duration) : -1;
		const growing = !!beat && this.uniforms.growthBeat.value < 1;
		this.uniforms.detail.value = clamp(Math.log(this.fittedDistance / Math.max(this.camera.position.distanceTo(this.position), 1)) / 1.65);
		if (this.wash) this.wash.visible = this.uniforms.ground.value * this.uniforms.lift.value > 0.003;
		if (changed || moving || motion || flight || growing || fieldMix < 1) {
			this.camera.updateMatrixWorld();
			this.projection.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse);
			this.renderer.render(this.scene, this.camera);
			this.drawLabels();
			if (this.drawCalls !== this.renderer.info.render.calls) {
				this.drawCalls = this.renderer.info.render.calls;
				this.host.dataset.drawCalls = String(this.drawCalls);
			}
			if (!this.host.dataset.firstFrame) {
				this.host.dataset.firstFrame = String(performance.now());
				this.callbacks.ready();
			}
		}
		if (!this.frame && (moving || this.motion || this.flight || growing || fieldMix < 1)) this.frame = requestAnimationFrame(this.draw);
	};

	private paintInset() {
		const context = this.inset.getContext("2d")!, g = this.geometry!;
		context.clearRect(0, 0, 280, 170);
		const scale = Math.min(240 / g.width, 135 / g.depth);
		context.fillStyle = palette(this.paint!.dark).stage[2]!;
		context.globalAlpha = 0.45;
		for (let i = 0; i < g.importance.length; i++) {
			if (!this.paint!.active.has(g.ids[i]!)) continue;
			context.fillRect(140 + g.positions[i * 3]! * scale, 85 + g.positions[i * 3 + 2]! * scale, 2, 2);
		}
		context.globalAlpha = 1;
	}

	private drawLabels() {
		const context = this.context;
		context.clearRect(0, 0, this.width, this.height);
		const g = this.geometry, paint = this.paint;
		if (!g || !paint) return;
		const ink = palette(paint.dark), detail = this.uniforms.detail.value;
		this.drawFocusedChain(ink.selectInk, detail, g.importance.length);
		const boxes = this.labelBoxes;
		const limit = this.width < 700 ? 16 : boxes.length;
		const selected = paint.selected ? this.pointIndex.get(paint.selected) ?? -1 : -1;
		const near = this.near;
		let placed = 0;
		for (let i = 0; i < this.labelQueue.length + 2 && placed < limit; i++) {
			const label = i === 0 ? g.labels[selected] : i === 1 ? g.labels[this.hovered] : this.labelQueue[i - 2];
			if (!label || (i === 1 && this.hovered === selected)) continue;
			const { id, point, name, kind } = label;
			const mandatory = i < 2;
			if (!mandatory && (point === selected || point === this.hovered)) continue;
			if (kind === "node" && (!paint.active.has(id) || (!mandatory && !paint.visible.has(id) && !near.has(id)))) continue;
			const importance = g.importance[point] ?? 0;
			const important = importance >= (detail > 0.63 ? 0 : detail > 0.36 ? 4 : 18);
			const globalHub = !paint.selected && (importance >= 30 || paint.states.get(id)?.dueRing);
			const region = this.regionDetails.get(point);
			if (kind !== "node" && !region) continue;
			const peak = this.shape === "mountain" && this.peaks.has(point);
			const plaque = kind === "continent" || peak;
			const alpha = kind === "continent" ? 1 - ease(clamp((detail - 0.18) / 0.45))
				: peak ? 1 - 0.65 * ease(clamp((detail - 0.60) / 0.40))
				: kind === "plate" ? ease(clamp(detail / 0.24)) * (1 - ease(clamp((detail - 0.62) / 0.28)))
					: mandatory || near.has(id) ? 1 : globalHub ? 0.68 : important ? ease(clamp((detail - 0.14) / 0.33)) : 0;
			if (alpha < 0.03) continue;
			const p = this.project(peak ? region!.peak : point);
			if (p.z < -1 || p.z > 1 || p.x < -24 || p.x > this.width + 24 || p.y < -24 || p.y > this.height + 24) continue;
			const font = plaque ? "600 14px" : kind === "plate" || mandatory || near.has(id) ? "600 12px" : "400 11px";
			const family = "system-ui, 'Microsoft YaHei', sans-serif";
			context.font = `${font} ${family}`;
			const text = kind === "continent" ? (name.endsWith("大陆") ? name : `${name}大陆`)
				: peak ? `${name}主峰` : region ? `${name} · ${region.count}` : name;
			const shown = text.length > 32 ? `${text.slice(0, 31)}…` : text;
			const subtitle = kind === "continent" ? `${region!.count} 命题 · 最高 ${region!.maximum} 层推理`
				: peak ? `推理深度 ${region!.maximum} 层` : "";
			const key = `${font}:${shown}`;
			let measure = this.textMeasure.get(key);
			if (measure === undefined) { measure = context.measureText(shown).width; this.textMeasure.set(key, measure); }
			let subWidth = 0;
			if (subtitle) {
				let width = this.textMeasure.get(subtitle);
				if (width === undefined) { context.font = `400 11px ${family}`; width = context.measureText(subtitle).width; this.textMeasure.set(subtitle, width); }
				subWidth = width;
			}
			const w = Math.max(measure, subWidth) + (plaque ? 18 : 10), h = plaque ? 36 : 18;
			for (let side = 0; side < 4; side++) {
				const x = clamp(p.x + (side < 2 ? -w / 2 : side === 2 ? 12 : -w - 12), 6, this.width - w - 6);
				const plaqueGap = kind === "continent" && this.shape === "stars" ? 54 : 23;
				const dy = plaque ? (side === 0 ? -h - plaqueGap : side === 1 ? 13 : -h / 2) : (side === 0 ? 11 : side === 1 ? -h - 12 : -9);
				const y = clamp(p.y + dy, 6, this.height - h - 6);
				let overlap = false;
				for (let j = 0; j < placed && !overlap; j++) {
					const b = boxes[j]!;
					overlap = x < b.x + b.w && x + w > b.x && y < b.y + b.h && y + h > b.y;
				}
				if (overlap) continue;
				const box = boxes[placed++]!;
				box.x = x; box.y = y; box.w = w; box.h = h;
				context.globalAlpha = alpha * (!paint.selected || this.cone.has(id) || mandatory || plaque ? 1 : this.selectedPlate.has(id) ? 0.76 : 0.40);
				context.textBaseline = "middle"; context.lineWidth = 0.6;
				context.fillStyle = ink.paper;
				const labelInk = id === paint.selected ? ink.selectInk : label.finance ? ink.financeInk : ink.text;
				context.strokeStyle = id === paint.selected ? ink.selectInk : label.finance ? ink.financeInk : ink.fogInk;
				if (plaque && side < 2) {
					context.beginPath(); context.moveTo(clamp(p.x, x + 8, x + w - 8), side === 0 ? y + h : y);
					context.lineTo(p.x, p.y); context.stroke();
				}
				context.beginPath(); context.roundRect(x, y, w, h, 4); context.fill(); context.stroke();
				context.fillStyle = labelInk;
				context.font = `${font} ${family}`;
				context.textAlign = plaque ? "center" : "left";
				context.fillText(shown, plaque ? x + w / 2 : x + 5, y + (plaque ? 11 : 9));
				if (subtitle) { context.font = `400 11px ${family}`; context.fillText(subtitle, x + w / 2, y + 25); }
				break;
			}
		}
		context.globalAlpha = 1;
		if (this.labelCount !== placed) {
			this.labelCount = placed;
			this.host.dataset.labels = String(this.labelCount);
		}
		if (this.width >= 630 && this.height >= 350) this.drawInset(ink);
		if (this.area) {
			const { from, to } = this.area;
			context.strokeStyle = ink.selectInk;
			context.setLineDash([4, 3]);
			context.strokeRect(from.x, from.y, to.x - from.x, to.y - from.y);
			context.setLineDash([]);
		}
	}

	private drawFocusedChain(color: string, detail: number, nodeCount: number) {
		if (this.shape !== "stars" || !this.focusedSegments.length) return;
		const context = this.context;
		context.strokeStyle = color;
		context.lineWidth = 1.8 + detail * 1.4;
		for (const { from, to, broken } of this.focusedSegments) {
			const a = this.project(from), x = a.x, y = a.y, z = a.z;
			const b = this.project(to);
			if (z < -1 || z > 1 || b.z < -1 || b.z > 1) continue;
			const dx = b.x - x, dy = b.y - y, distance = Math.hypot(dx, dy);
			const start = from < nodeCount ? 4.5 : 0, end = to < nodeCount ? 4.5 : 0;
			if (distance <= start + end) continue;
			context.setLineDash(broken ? [7, 3] : []);
			context.beginPath();
			context.moveTo(x + dx * start / distance, y + dy * start / distance);
			context.lineTo(b.x - dx * end / distance, b.y - dy * end / distance);
			context.stroke();
		}
		context.setLineDash([]);
	}

	private drawInset(ink: ReturnType<typeof palette>) {
		const context = this.context, g = this.geometry!;
		const width = 140, height = 85, x = 14, y = this.height - height - 68;
		context.fillStyle = ink.paper; context.strokeStyle = ink.ridge; context.lineWidth = 0.75;
		context.beginPath(); context.roundRect(x, y, width, height, 6); context.fill(); context.stroke();
		context.save(); context.clip();
		context.drawImage(this.inset, x, y, width, height);
		const scale = Math.min(120 / g.width, 67.5 / g.depth);
		const corners = [[0, 0], [this.width, 0], [this.width, this.height], [0, this.height]];
		context.strokeStyle = ink.selectInk; context.fillStyle = ink.selectInk; context.lineWidth = 1;
		context.beginPath();
		for (const [i, [px, py]] of corners.entries()) {
			if (!this.groundPoint(px!, py!, this.position)) {
				this.controls.getTarget(this.position, false);
				this.position.x += (i === 0 ? -1 : 1) * g.width * 2; this.position.z -= g.depth * 2;
			}
			const mx = x + width / 2 + this.position.x * scale, my = y + height / 2 + this.position.z * scale;
			if (i === 0) context.moveTo(mx, my); else context.lineTo(mx, my);
		}
		context.closePath();
		context.globalAlpha = 0.12; context.fill(); context.globalAlpha = 1; context.stroke();
		context.restore();
	}

	private disposeGeometry() {
		for (const object of [this.points, this.lines, this.wash]) {
			this.scene.remove(object); object.geometry.dispose(); object.material.dispose();
		}
	}

	getCamera(): SpaceCamera | undefined {
		if (!this.geometry) return undefined;
		return { position: this.controls.getPosition(new THREE.Vector3(), false).toArray(),
			target: this.controls.getTarget(new THREE.Vector3(), false).toArray() };
	}

	dispose() {
		this.disposed = true;
		cancelAnimationFrame(this.frame);
		this.observer.disconnect();
		this.controls.dispose();
		this.renderer.domElement.removeEventListener("webglcontextlost", this.callbacks.lost);
		this.renderer.domElement.remove();
		const release = () => {
			this.disposeGeometry();
			for (const data of new Set([this.emptyField, this.priorField, this.nextField])) data.dispose();
			this.renderer.dispose();
			this.renderer.forceContextLoss();
		};
		if (this.shadersReady) release();
		else void this.compiling.then(release);
	}
}
