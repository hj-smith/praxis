import * as THREE from "three";
import CameraControls from "camera-controls";
import type { BrainMesh } from "../src/core/graph-brain-anatomy.ts";
import { BRAIN_DEPTH, BRAIN_FIELD, BRAIN_FIBER_STEPS, BRAIN_HEIGHT, BRAIN_WIDTH, brainWave } from "../src/core/graph-brain-kernel.ts";
import { FIRE_HOPS } from "../src/core/graph-learning.ts";
import { GRAPH_STAGE, graphStarFlags } from "../src/core/graph-star-kernel.ts";
import { buildSpaceSourcePalette, computeSpaceLabelSafeRect, indexGraphSpaceLineage, isLabelBoxInSafeRect, sampleSpaceTerrain, SPACE_HEIGHT, TERRAIN_SIZE, terrainExtent, type SpaceChain, type SpaceGeometry, type SpaceInk, type SpaceShape } from "../src/core/graph-space-kernel.ts";
import type { NodeLearnState, TerrainMemoryBand } from "../src/core/graph-terrain.ts";
import { CortexSurface, NO_HIT, SpaceOrbit } from "./graph-space-orbit";
import { brainDepthFragment, brainFragment, brainVertex, fiberFragment, fiberVertex, lineFragment, lineVertex, pointFragment, pointVertex, washFragment, washVertex } from "./graph-space-shaders";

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
	sourceLabels?: ReadonlyMap<string, string>;
	chains: readonly SpaceChain[];
	at: number;
	beat: { at: number; began: number; duration: number; nodeIds: ReadonlySet<string>; reviews: ReadonlySet<string>; lessons: ReadonlySet<string> } | null;
	due?: ReadonlySet<string>;
	ink: SpaceInk;
	analogies: boolean;
	dark: boolean;
};

type Point2 = { x: number; y: number };
type LabelBox = { x: number; y: number; w: number; h: number };
type BrainLabelPoint = Point2 & { depth: number };
export type SpaceCamera = { position: [number, number, number]; target: [number, number, number]; orientation?: [number, number, number, number] };
type Callbacks = { select: (id: string | null) => void; context: (id: string, point: Point2) => void; lift: () => void; ready: () => void; lost: () => void; area: (ids: string[]) => void };

const palette = (dark: boolean) => dark ? {
	paper: "#242620", ridge: "#9aa99a", fogInk: "#858f86", bridge: "#9bbde1", secondaryInk: "#76b0d0", edge: "#9cb6a1", cellLight: "#edffbd", impulseInk: "#f0a9e8",
	green: "#78b481", rust: "#de906d", amber: "#efbd72", gold: "#ddc481", selectInk: "#efa7e4",
	stage: ["#879187", "#a3afa4", "#8bb8a9", "#92ba87", "#b8d6a0"], text: "#e2ebd6",
	memory: { unpracticed: "#a1a29a", forgotten: "#d5876b", due: "#dbab66", stable: "#b5cb94", fading: "#a4b3bb" },
} : {
	paper: "#f4f6ee", ridge: "#5d7467", fogInk: "#85968c", bridge: "#3e74a6", secondaryInk: "#387ea4", edge: "#4b6b58", cellLight: "#bcd777", impulseInk: "#a02590",
	green: "#397444", rust: "#9e502c", amber: "#a95610", gold: "#987022", selectInk: "#852781",
	stage: ["#87958a", "#8b9b90", "#396859", "#568347", "#235524"], text: "#263f2d",
	memory: { unpracticed: "#7b867c", forgotten: "#a6503b", due: "#aa671f", stable: "#415f3b", fading: "#526b7b" },
};

const clamp = (value: number, low = 0, high = 1) => Math.max(low, Math.min(high, value));
const ease = (value: number) => value * value * (3 - 2 * value);
const DAY = 86_400_000;
const BRIDGE_STEPS = 24;
const UP = new THREE.Vector3(0, 1, 0);
const ANGLE = { flat: 0.0001, mountain: 1.02, stars: 1.10, brain: 0.90 } as const;
const BRAIN_AZIMUTH = 0.26;
const BRAIN_TURN_MS = 1700;
const BRAIN_CLOSE_DETAIL = 0.77;
const BRAIN_CLOSE_POINTS = 96;
const COLOR_KEYS = ["rust", "amber", "gold", "selectInk", "green", "fogInk", "ridge", "secondaryInk", "cellLight", "impulseInk"] as const;
const [LABEL_REGION, LABEL_NEAR, LABEL_HUB, LABEL_DETAIL] = [0, 1, 2, 3];
const DOMAIN_HUES = [0.56, 0.76, 0.08, 0.92, 0.44, 0.16] as const;

export function brainLabelLimits(viewportWidth: number) {
	if (viewportWidth < 640) {
		return {
			maxLabels: 6,
			maxWidth: Math.min(148, Math.max(96, Math.floor(viewportWidth * 0.40))),
			margin: 10,
		};
	}
	if (viewportWidth < 1024) {
		return { maxLabels: 12, maxWidth: 204, margin: 6 };
	}
	return { maxLabels: 24, maxWidth: 268, margin: 4 };
}

function domainHexColor(domain: number, ink: ReturnType<typeof palette>, dark: boolean): string {
	if (domain <= 0) return ink.text;
	if (domain === 1) return ink.secondaryInk;
	const hue = DOMAIN_HUES[(domain - 1) % DOMAIN_HUES.length]! + Math.floor((domain - 1) / DOMAIN_HUES.length) * 0.05;
	const temp = new THREE.Color().setHSL(hue % 1, dark ? 0.56 : 0.52, dark ? 0.72 : 0.36, THREE.SRGBColorSpace);
	return `#${temp.getHexString()}`;
}

function setDomainColor(target: THREE.Color, domain: number, ink: ReturnType<typeof palette>, dark: boolean) {
	if (domain === 1) target.set(ink.secondaryInk);
	else {
		const hue = DOMAIN_HUES[(domain - 1) % DOMAIN_HUES.length]! + Math.floor((domain - 1) / DOMAIN_HUES.length) * 0.05;
		target.setHSL(hue % 1, dark ? 0.52 : 0.46, dark ? 0.68 : 0.38, THREE.SRGBColorSpace);
	}
	target.convertLinearToSRGB();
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
	private readonly software: boolean;
	private camera = new THREE.PerspectiveCamera(46, 1, 0.8, 8500);
	private controls: CameraControls;
	private orbit = new SpaceOrbit(this.camera, () => this.visibleView(), (ray, limit) => this.surfaceHit(ray, limit));
	private brainMesh?: BrainMesh;
	private brainSurface?: CortexSurface;
	private meshBounds = new THREE.Box3();
	private terrainBounds = new THREE.Box3();
	private worldRay = new THREE.Ray();
	private workPoint = new THREE.Vector3();
	private facingPoint = new THREE.Vector3();
	private witness = -1;
	private visibleProjection = new THREE.Matrix4();
	private pointers = new Map<number, Point2>();
	private gesture?: { mode: "orbit" | "pan" | "pinch"; at: number; moved: boolean };
	private grabbed = false;
	private wheelPoint?: { point: THREE.Vector3; closer: boolean; passage?: true; x: number; y: number; at: number };
	private prevOrbitPose?: ReturnType<SpaceOrbit["pose"]>;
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
	private cortex: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
	private cortexDepth: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
	private fibers: THREE.LineSegments<THREE.BufferGeometry, THREE.ShaderMaterial>;
	private dueContext: CanvasRenderingContext2D;
	private duePoints: number[] = [];
	private hasPulse = false;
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
	/** Parallel to labelQueue: region, always shown, hub, or shown once zoomed in. */
	private labelRules = new Uint8Array();
	private labelWidths = new Float32Array();
	private brainStale = true;
	private preview = false;
	private previewCounts = new Map<THREE.BufferGeometry, number>();
	private chainIndex?: { chains: SpacePaint["chains"]; byId: Map<string, SpaceChain>; cone: ReturnType<typeof indexGraphSpaceLineage> };
	private brainLabels: SpaceGeometry["labels"] = [];
	private brainRegions: SpaceGeometry["labels"] = [];
	private brainLabelCells = new Uint32Array();
	private brainInterior = new Map<number, BrainLabelPoint>();
	private cortexSight = new Float32Array();
	private labelsPending = false;
	private sightBudget = 0;
	private brainMetrics = new Map<string, { text: string; width: number }>();
	private regionDetails = new Map<number, { count: number; maximum: number; peak: number }>();
	private peaks = new Set<number>();
	private labelBoxes: LabelBox[] = Array.from({ length: 40 }, () => ({ x: 0, y: 0, w: 0, h: 0 }));
	private labelObstacles: LabelBox[] = [];
	private sourceColors = new Map<string, string>();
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
	private motion?: { began: number; ground: number; brain: number };
	private turning?: number;
	private fieldBegan = 0;
	private emptyField = texture(new Float32Array(TERRAIN_SIZE * TERRAIN_SIZE * 4));
	private priorField = this.emptyField;
	private nextField = this.emptyField;
	private cortexBegan = -Infinity;
	private makeCoverage(data: Uint8Array) {
		const field = new THREE.DataTexture(data, BRAIN_FIELD, BRAIN_FIELD, THREE.RGFormat, THREE.UnsignedByteType);
		field.minFilter = field.magFilter = THREE.LinearFilter;
		field.needsUpdate = true;
		return field;
	}
	private emptyCoverage = this.makeCoverage(new Uint8Array(BRAIN_FIELD * BRAIN_FIELD * 2));
	private priorCoverage = this.emptyCoverage;
	private nextCoverage = this.emptyCoverage;
	private fittedDistance = 900;
	private datum = Infinity;
	private flight?: { began: number; from: THREE.Vector3; to: THREE.Vector3; distance: number; endDistance: number; direction: THREE.Vector3 };
	private textMeasure = new Map<string, number>();
	private inset = document.createElement("canvas");
	private uniforms = {
		fieldPrevious: { value: this.emptyField }, fieldCurrent: { value: this.emptyField }, fieldExtent: { value: new THREE.Vector2(1, 1) },
		cortexPrevious: { value: this.emptyCoverage }, cortexCurrent: { value: this.emptyCoverage }, cortexMix: { value: 1 },
		brainMix: { value: 0 }, darkMode: { value: 0 }, pulsePhase: { value: -1 },
		fieldMix: { value: 1 }, ground: { value: 0 }, lift: { value: 0 }, cursor: { value: 0 }, growthBeat: { value: -1 },
		detail: { value: 0 }, cortexWindow: { value: new THREE.Vector2() }, pixelRatio: { value: 1 }, viewport: { value: new THREE.Vector2(1, 1) },
		rust: { value: new THREE.Color() }, amber: { value: new THREE.Color() }, gold: { value: new THREE.Color() }, selectInk: { value: new THREE.Color() },
		green: { value: new THREE.Color() }, fogInk: { value: new THREE.Color() }, ridge: { value: new THREE.Color() },
		secondaryInk: { value: new THREE.Color() }, cellLight: { value: new THREE.Color() }, impulseInk: { value: new THREE.Color() },
	};

	constructor(private host: HTMLElement, private labels: HTMLCanvasElement, private dueCanvas: HTMLCanvasElement, private shape: SpaceShape, private callbacks: Callbacks, initialCamera?: SpaceCamera) {
		this.initialCamera = initialCamera;
		const context = labels.getContext("2d");
		const dueContext = dueCanvas.getContext("2d");
		if (!context || !dueContext) throw new Error("Canvas 2D unavailable");
		this.dueContext = dueContext;
		this.context = context;
		this.inset.width = 280; this.inset.height = 170;
		this.uniforms.ground.value = Number(shape === "flat" || shape === "mountain");
		this.uniforms.brainMix.value = Number(shape === "brain");
		this.uniforms.lift.value = Number(shape !== "flat");
		const options: THREE.WebGLRendererParameters = { antialias: true, alpha: false, powerPreference: "high-performance" };
		this.renderer = new THREE.WebGLRenderer(options);
		// Multisampling is particularly expensive on software rasterizers. Only replace
		// this still-empty context on those machines, before attaching the canvas.
		const gl = this.renderer.getContext();
		const debug = gl.getExtension("WEBGL_debug_renderer_info");
		this.software = !!debug && /swiftshader|llvmpipe|software rasterizer|basic render driver/i.test(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL));
		if (this.software && gl.getContextAttributes()?.antialias) {
			this.renderer.dispose();
			this.renderer.forceContextLoss();
			this.renderer = new THREE.WebGLRenderer({ ...options, antialias: false });
		}
		const linearField = this.renderer.extensions.has("OES_texture_float_linear");
		if (linearField) this.emptyField.minFilter = this.emptyField.magFilter = THREE.LinearFilter;
		const material = (vertexShader: string, fragmentShader: string) => new THREE.ShaderMaterial({
			uniforms: this.uniforms, vertexShader, fragmentShader, transparent: true, depthWrite: false,
			defines: linearField ? { FIELD_LINEAR: 1 } : {},
		});
		this.points = new THREE.Points(new THREE.BufferGeometry(), material(pointVertex, pointFragment));
		this.lines = new THREE.LineSegments(new THREE.BufferGeometry(), material(lineVertex, lineFragment));
		this.wash = new THREE.Mesh(new THREE.BufferGeometry(), material(washVertex, washFragment));
		const silhouette = new THREE.BufferGeometry();
		this.cortex = new THREE.Mesh(silhouette, material(brainVertex, brainFragment));
		this.cortexDepth = new THREE.Mesh(silhouette, new THREE.ShaderMaterial({ vertexShader: brainVertex, fragmentShader: brainDepthFragment, colorWrite: false }));
		this.cortex.material.depthWrite = true;
		// Only the nearest anatomical surface shades the shell. Fibers remain visible through it.
		this.cortex.onAfterRender = (renderer) => renderer.clearDepth();
		this.fibers = new THREE.LineSegments(new THREE.BufferGeometry(), material(fiberVertex, fiberFragment));
		this.cortexDepth.frustumCulled = this.cortex.frustumCulled = this.fibers.frustumCulled = false;
		this.cortex.renderOrder = -1;
		this.fibers.renderOrder = 1;
		this.points.frustumCulled = this.lines.frustumCulled = this.wash.frustumCulled = false;
		this.points.renderOrder = 2;
		this.lines.renderOrder = 1;
		this.wash.material.side = THREE.DoubleSide;
		this.wash.material.forceSinglePass = true;
		this.scene.add(this.cortexDepth, this.cortex, this.wash, this.lines, this.fibers, this.points);
		this.compiling = this.renderer.compileAsync(this.scene, this.camera).then(() => {
			this.shadersReady = true;
			if (!this.disposed) this.requestFrame();
		});
		const canvas = this.renderer.domElement;
		canvas.className = "absolute inset-0 block h-full w-full touch-none outline-none";
		canvas.tabIndex = 0;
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
		this.configureInput();
		for (const event of ["control", "transitionstart", "wake"] as const) this.controls.addEventListener(event, this.requestFrame);
		canvas.addEventListener("pointerdown", this.onDown, true);
		canvas.addEventListener("pointermove", this.onMove);
		canvas.addEventListener("wheel", this.onWheel, { passive: false, capture: true });
		canvas.addEventListener("pointerleave", this.onLeave);
		canvas.addEventListener("pointerup", this.onUp);
		canvas.addEventListener("pointercancel", this.onCancel);
		canvas.addEventListener("lostpointercapture", this.onCancel);
		canvas.addEventListener("dblclick", this.onDouble);
		canvas.addEventListener("contextmenu", (event) => event.preventDefault());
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
		if (this.geometry) this.fitGeometry();
		this.renderer.setPixelRatio(dpr);
		this.renderer.setSize(this.width, this.height, false);
		this.labels.width = Math.round(this.width * dpr);
		this.labels.height = Math.round(this.height * dpr);
		this.context.setTransform(dpr, 0, 0, dpr, 0, 0);
		this.dueCanvas.width = this.labels.width;
		this.dueCanvas.height = this.labels.height;
		this.dueContext.setTransform(dpr, 0, 0, dpr, 0, 0);
		this.requestFrame();
	};

	private fitGeometry() {
		const { width, depth } = this.geometry!;
		this.fittedDistance = Math.max(depth, width / Math.max(this.camera.aspect, 0.45)) / (2 * Math.tan(THREE.MathUtils.degToRad(23))) * 1.20;
	}

	setGeometry(g: SpaceGeometry, mesh: BrainMesh) {
		const first = !this.geometry;
		if (first) {
			const shell = this.cortex.geometry;
			attr(shell, "position", mesh.positions, 3);
			attr(shell, "normal", mesh.normals, 3);
			attr(shell, "cortexChart", mesh.chart, 2);
			attr(shell, "grooveDepth", mesh.grooves, 1);
			attr(shell, "part", mesh.parts, 1);
			// Depth and colour passes share a surface. Picking always uses mesh.indexes.
			const combined = new Uint16Array(mesh.previewIndexes.length + mesh.indexes.length);
			combined.set(mesh.previewIndexes);
			combined.set(mesh.indexes, mesh.previewIndexes.length);
			shell.setIndex(new THREE.BufferAttribute(combined, 1));
			shell.setDrawRange(mesh.previewIndexes.length, mesh.indexes.length);
		}
		this.geometry = g;
		this.cortexSight = new Float32Array(g.importance.length * 5);
		if (first) {
			this.brainMesh = mesh;
			this.meshBounds.setFromBufferAttribute(this.cortex.geometry.getAttribute("position") as THREE.BufferAttribute);
			this.meshBounds.expandByScalar(2.2);
		}
		this.updateBounds();
		this.pointIndex = new Map(g.ids.map((id, i) => [id, i]));
		this.labelOrder = g.labels.slice().sort((a, b) => (g.importance[b.point] ?? 0) - (g.importance[a.point] ?? 0) || b.count - a.count);
		this.regionDetails.clear();
		this.uniforms.fieldExtent.value.set(terrainExtent(g.width), terrainExtent(g.depth));
		const points = new THREE.BufferGeometry();
		attr(points, "position", g.positions, 3);
		attr(points, "parentPoint", g.parents, 3);
		attr(points, "brainPoint", g.brain.positions, 3);
		attr(points, "brainParent", g.brain.parents, 3);
		attr(points, "charge", new Float32Array(g.ids.length), 1, true);
		attr(points, "lobeColor", new Float32Array(g.ids.length * 3), 3, true);
		attr(points, "shapeData", new Float32Array(g.ids.length * 4), 4, true);
		attr(points, "stateData", new Float32Array(g.ids.length * 4), 4, true);
		attr(points, "inkColor", new Float32Array(g.ids.length * 3), 3, true);
		this.previewCounts.clear();
		this.preparePreview(points, 1, 2200);
		this.points.geometry.dispose();
		this.points.geometry = points;
		this.setLineGeometry();
		this.chainIndex = undefined;
		this.labelWidths = new Float32Array(g.importance.length * 2);
		this.brainStale = true;
		if (this.showsBrain()) this.setFiberGeometry(g);
		else { this.fibers.geometry.dispose(); this.fibers.geometry = new THREE.BufferGeometry(); }
		const wash = new THREE.BufferGeometry();
		attr(wash, "position", g.washes, 3);
		this.wash.geometry.dispose();
		this.wash.geometry = wash;
		this.datum = Infinity;
		this.fitGeometry();
		if (first && this.initialCamera) {
			this.lastSelected = this.paint?.selected ?? null;
			const { position, target, orientation } = this.initialCamera;
			if (this.shape === "flat") void this.controls.setLookAt(...position, ...target, false);
			else if (orientation) this.orbit.go({ position: new THREE.Vector3(...position), target: new THREE.Vector3(...target), rotation: new THREE.Quaternion(...orientation) });
			else this.reset(false);
		} else if (first) {
			this.reset(false);
			if (this.shape === "brain") this.startTurn(0);
		}
		if (this.paint) { this.setPaint(this.paint); this.paintInset(); }
		this.requestFrame();
	}

	/** Prefix a stable sample to the original draw order. Panning never changes the pick index. */
	private preparePreview(buffer: THREE.BufferGeometry, group: number, budget: number) {
		const count = buffer.getAttribute("position").count;
		if (this.geometry!.importance.length < 10000 || count <= group * budget) return;
		const prefix = group * budget;
		const ids = new Uint32Array(prefix + count);
		for (let i = 0; i < budget; i++) {
			const offset = Math.floor(i * count / prefix) * group;
			for (let j = 0; j < group; j++) ids[i * group + j] = offset + j;
		}
		for (let i = 0; i < count; i++) ids[prefix + i] = i;
		buffer.setIndex(new THREE.BufferAttribute(ids, 1));
		buffer.setDrawRange(prefix, count);
		this.previewCounts.set(buffer, prefix);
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
		this.previewCounts.delete(previous);
		this.preparePreview(line, 2, 1600);
		lines.geometry = line;
		previous.dispose();
	}

	/** Fibers and cortex labels cost more than the rest of the scene and only the brain shows them. */
	private showsBrain() {
		return this.shape === "brain" || this.uniforms.brainMix.value > 0.003;
	}

	private setFiberGeometry(g: SpaceGeometry) {
		const fiber = new THREE.BufferGeometry();
		const count = g.edges.length * BRAIN_FIBER_STEPS * 2;
		const positions = new Float32Array(count * 3), cortex = new Float32Array(count * 3);
		const styles = new Float32Array(count * 4);
		for (const [edge, { from, to }] of g.edges.entries()) {
			const start = edge * BRAIN_FIBER_STEPS * 2;
			for (let vertex = 0; vertex < BRAIN_FIBER_STEPS * 2; vertex++) {
				const step = (vertex >> 1) + (vertex & 1), t = step / BRAIN_FIBER_STEPS;
				const i = start + vertex;
				styles[i * 4 + 1] = t;
				const trace = (edge * (BRAIN_FIBER_STEPS + 1) + step) * 3;
				for (let axis = 0; axis < 3; axis++) {
					positions[i * 3 + axis] = THREE.MathUtils.lerp(g.positions[from * 3 + axis]!, g.positions[to * 3 + axis]!, t);
					cortex[i * 3 + axis] = g.brain.fibers[trace + axis]!;
				}
			}
		}
		attr(fiber, "position", positions, 3);
		attr(fiber, "brainPoint", cortex, 3);
		attr(fiber, "lineColor", new Float32Array(count * 3), 3, true);
		attr(fiber, "fiberData", styles, 4, true);
		this.fibers.geometry.dispose();
		this.previewCounts.delete(this.fibers.geometry);
		this.preparePreview(fiber, BRAIN_FIBER_STEPS * 2, 1000);
		this.fibers.geometry = fiber;
	}

	setPaint(paint: SpacePaint) {
		const previous = this.paint;
		this.paint = paint;
		const g = this.geometry;
		if (!g || !this.points || !this.lines) return;
		const ink = palette(paint.dark);
		for (const key of COLOR_KEYS) this.uniforms[key].value.set(ink[key]).convertLinearToSRGB();
		this.renderer.setClearColor(ink.paper);
		this.uniforms.darkMode.value = Number(paint.dark);
		if (this.chainIndex?.chains !== paint.chains) {
			const byId = new Map(paint.chains.map((chain) => [chain.id, chain]));
			const links: { from: string; to: string }[] = [];
			for (const { from, to, id } of g.edges) if (byId.has(id)) links.push({ from: g.ids[from]!, to: g.ids[to]! });
			this.chainIndex = { chains: paint.chains, byId, cone: indexGraphSpaceLineage(links) };
		}
		const chains = this.chainIndex.byId;
		const brain = this.showsBrain();
		if (brain && !this.fibers.geometry.getAttribute("fiberData")) this.setFiberGeometry(g);
		this.brainStale = !brain;
		const broken = new Set(paint.chains.filter(({ conclusion, premises }) => paint.states.get(conclusion)?.stage === "lit" &&
			premises.some((id) => paint.weakPremises.has(id))).map(({ id }) => id));
		this.cone = paint.selected ? this.chainIndex.cone(paint.selected) : new Set();
		this.near = new Set(paint.selected ? paint.chains.flatMap(({ conclusion, premises }) =>
			conclusion === paint.selected || premises.includes(paint.selected!) ? [conclusion, ...premises] : []) : []);
		const selectedIndex = paint.selected ? this.pointIndex.get(paint.selected) : undefined;
		const prefix = this.previewCounts.get(this.points.geometry);
		const index = this.points.geometry.index;
		if (prefix && index && index.getX(0) !== (selectedIndex ?? 0)) {
			index.setX(0, selectedIndex ?? 0);
			index.needsUpdate = true;
		}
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
		this.labelQueue = importantLabels.concat(remainingLabels).filter(({ id, kind, point }) => kind === "node"
			? paint.active.has(id) && (paint.visible.has(id) || this.near.has(id)) : this.regionDetails.has(point));
		this.labelRules = Uint8Array.from(this.labelQueue, ({ id, kind, point }) => kind !== "node" ? LABEL_REGION
			: this.near.has(id) ? LABEL_NEAR
			: !paint.selected && (g.importance[point]! >= 30 || paint.states.get(id)?.dueRing) ? LABEL_HUB : LABEL_DETAIL);
		if (previous?.active !== paint.active) this.updateBounds();
		if (brain) this.rankBrainLabels(paint);
		const shape = this.points.geometry.getAttribute("shapeData");
		const states = this.points.geometry.getAttribute("stateData");
		const colors = this.points.geometry.getAttribute("inkColor");
		const charge = this.points.geometry.getAttribute("charge");
		const lobeColors = this.points.geometry.getAttribute("lobeColor");
		const fiberColors = brain ? this.fibers.geometry.getAttribute("lineColor") : undefined;
		const fiberData = brain ? this.fibers.geometry.getAttribute("fiberData") : undefined;
		const roots = (ids: ReadonlySet<string>) => new Set([...ids].flatMap((id) => {
			const i = this.pointIndex.get(id);
			return i !== undefined && paint.active.has(id) ? [i] : [];
		}));
		const available = paint.beat ? new Set(chains.keys()) : new Set<string>();
		const reviews = paint.beat?.reviews.size ? brainWave(g.edges, roots(paint.beat.reviews), available, true, FIRE_HOPS * 2) : null;
		const lessons = paint.beat?.lessons.size ? brainWave(g.edges, roots(paint.beat.lessons), available, false, FIRE_HOPS * 2) : null;
		this.hasPulse = !!(reviews?.size || lessons?.size);
		this.duePoints = [];
		const lineColors = this.lines.geometry.getAttribute("lineColor");
		const lineData = this.lines.geometry.getAttribute("edgeData");
		const regions = new Map(g.labels.filter(({ kind }) => kind !== "node").map((label) => [label.point, label]));
		const color = new THREE.Color();
		const tints = new Map<string, THREE.Color>(), domainTints = new Map<number, THREE.Color>();
		const tint = (hex: string) => {
			let ready = tints.get(hex);
			if (!ready) tints.set(hex, ready = new THREE.Color(hex).convertLinearToSRGB());
			return ready;
		};
		const domainTint = (domain: number) => {
			let ready = domainTints.get(domain);
			if (!ready) { ready = new THREE.Color(); setDomainColor(ready, domain, ink, paint.dark); domainTints.set(domain, ready); }
			return ready;
		};
		if (!Number.isFinite(this.datum)) {
			for (const birth of paint.births.values()) this.datum = Math.min(this.datum, birth);
			if (!Number.isFinite(this.datum)) this.datum = paint.at;
		}
		this.uniforms.cursor.value = (paint.at - this.datum + 0.01) / DAY;
		const weight = (id: string) => !paint.selected || this.cone.has(id) ? 1 : this.near.has(id) ? 0.90 : this.selectedPlate.has(id) ? 0.80 : 0.32;
		const growthColor = new THREE.Color(ink.selectInk);
		const sourcePalette = paint.ink === "source"
			? buildSpaceSourcePalette(paint.active, paint.sources, paint.sourceLabels, paint.dark)
			: null;
		this.sourceColors = sourcePalette ? sourcePalette.colorBySource : new Map();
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
			const baseOpacity = paint.ink === "source" && node
				? Math.max(0.84, learn ? (learn.stage === "fog" ? 0.84 : 0.90 + learn.brightness * 0.10) : 0.86)
				: (learn ? learn.stage === "fog" ? 0.58 : 0.86 + learn.brightness * 0.14 : 0.82);
			const opacity = baseOpacity * visibility * weight(id);
			if (paint.ink === "source" && node) {
				const srcId = paint.sources.get(id);
				const srcHex = srcId ? sourcePalette?.colorBySource.get(srcId) : undefined;
				color.copy(tint(srcHex ?? ink.fogInk));
			}
			else if (paint.ink === "memory" && node) color.copy(tint(ink.memory[paint.memory.get(id) ?? "unpracticed"]));
			else if (paint.ink === "growth" && node) color.set(ink.stage[1]!).lerp(growthColor, clamp(1 - (paint.at - Math.max(birth, paint.activity[id] ?? birth)) / (30 * DAY))).convertLinearToSRGB();
			else color.copy(tint(priority && !node ? ink.selectInk : ink.stage[stage]!));
			colors.setXYZ(i, color.r, color.g, color.b);
			const domain = g.brain.domains[i] ?? 0;
			if (domain && paint.ink === "stage") {
				color.copy(domainTint(domain));
			}
			lobeColors.setXYZ(i, color.r, color.g, color.b);
			shape.setXYZW(i, g.importance[i] ?? region?.count ?? 0, node ? 0 : region ? 2 : 1,
				((grows ? paint.beat!.at : birth) - this.datum) / DAY, grows ? g.levels[i]! : -1000);
			states.setXYZW(i, stage, flags, opacity * Number(onMap), priority);
			const rawCharge = learn?.stage === "lit" ? learn.mastery : learn?.brightness ?? 0;
			charge.setX(i, paint.ink === "source" && node ? Math.max(rawCharge, 0.62) : rawCharge);
			const isDue = paint.due !== undefined ? paint.due.has(id) : Boolean(learn?.dueRing);
			if (node && onMap && isDue) this.duePoints.push(i);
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
			color.copy(tint(bridge ? ink.bridge : focused ? ink.selectInk : ink.edge));
			for (let vertex = this.lineOffsets[i]! * 2; vertex < this.lineOffsets[i + 1]! * 2; vertex++) {
				lineColors.setXYZ(vertex, color.r, color.g, color.b);
				lineData.setXYZW(vertex, Number(available) * opacity * Math.min(weight(from), weight(to)) * (matched || focused ? 1 : 0.23),
					Number(bridge || broken.has(edge.id)), bundle ? 2 : bridge ? 1 : 0, focused ? 0.75 : illuminated ? 0.18 : 0);
			}
			if (!fiberColors || !fiberData) continue;
			const cross = g.brain.sides[edge.from] !== g.brain.sides[edge.to];
			const reviewHop = reviews?.get(i), lessonHop = lessons?.get(i);
			const pulse = reviewHop !== undefined ? -(reviewHop + 1) : lessonHop !== undefined ? lessonHop + 1 : 0;
			const strength = bridge ? 0.48 : focused ? immediate ? 0.92 : 0.55 : illuminated ? 0.60 : cross ? 0.029 : 0.09;
			const fiberOpacity = available && !bundle ? Math.max(pulse ? 0.065 : 0, strength * Math.min(weight(from), weight(to)) * (matched || focused ? 1 : 0.23)) : 0;
			if (bridge) color.copy(tint(ink.selectInk));
			else if (paint.ink === "source" && !focused) {
				const srcId = paint.sources.get(from) ?? paint.sources.get(to);
				const srcHex = srcId ? sourcePalette?.colorBySource.get(srcId) : undefined;
				color.copy(tint(srcHex ?? ink.edge));
			}
			else if (illuminated && !focused) color.copy(tint(ink.green));
			else if (!focused && !cross && (g.brain.domains[edge.from] || g.brain.domains[edge.to])) {
				const d = g.brain.domains[edge.from] || g.brain.domains[edge.to] || 1;
				color.copy(domainTint(d));
			}
			const first = i * BRAIN_FIBER_STEPS * 2;
			for (let vertex = first; vertex < first + BRAIN_FIBER_STEPS * 2; vertex++) {
				fiberColors.setXYZ(vertex, color.r, color.g, color.b);
				fiberData.setX(vertex, fiberOpacity);
				fiberData.setZ(vertex, Number(bridge || broken.has(edge.id)));
				fiberData.setW(vertex, pulse);
			}
		}
		charge.needsUpdate = lobeColors.needsUpdate = true;
		if (fiberColors && fiberData) fiberColors.needsUpdate = fiberData.needsUpdate = true;
		shape.needsUpdate = states.needsUpdate = colors.needsUpdate = lineColors.needsUpdate = lineData.needsUpdate = true;
		if (!previous || previous.active !== paint.active || previous.dark !== paint.dark) this.paintInset();
		if (paint.selected !== this.lastSelected) {
			this.lastSelected = paint.selected;
			if (paint.selected) this.flyTo(paint.selected);
		}
		this.requestFrame();
	}

	private rankBrainLabels(paint: SpacePaint) {
		const g = this.geometry!;
		const degrees = new Uint32Array(g.importance.length);
		for (const { conclusion, premises } of paint.chains) {
			const to = this.pointIndex.get(conclusion);
			if (to !== undefined) degrees[to]! += premises.length;
			for (const id of premises) {
				const from = this.pointIndex.get(id);
				if (from !== undefined) degrees[from]!++;
			}
		}
		const rank = (id: string) => id === paint.selected ? 4 : this.near.has(id) || this.cone.has(id) ? 3
			: paint.due?.has(id) || paint.states.get(id)?.dueRing ? 2 : paint.states.get(id)?.stage === "lit" ? 1 : 0;
		this.brainLabels = g.labels.filter(({ kind, id }) => kind === "node" && paint.active.has(id))
			.map(label => ({ label, rank: rank(label.id) }))
			.sort((a, b) => b.rank - a.rank || degrees[b.label.point]! - degrees[a.label.point]! || a.label.point - b.label.point)
			.map(({ label }) => label);
		this.brainRegions = this.labelOrder.filter(({ kind, point, domain }) =>
			this.regionDetails.has(point) && (kind === "plate" || (kind === "continent" && !!domain && !this.labelOrder.some(label =>
				label.kind === "plate" && label.members?.some(index => (g.domains[index] ?? 0) === domain)))));
	}

	setTerrain(data: Float32Array, coverage: Uint8Array) {
		if (this.priorField !== this.emptyField) this.priorField.dispose();
		this.priorField = this.nextField;
		this.nextField = texture(data);
		this.nextField.minFilter = this.emptyField.minFilter;
		this.nextField.magFilter = this.emptyField.magFilter;
		this.uniforms.fieldPrevious.value = this.priorField;
		this.uniforms.fieldCurrent.value = this.nextField;
		this.fieldBegan = performance.now();
		if (this.priorCoverage !== this.emptyCoverage) this.priorCoverage.dispose();
		this.priorCoverage = this.nextCoverage;
		this.nextCoverage = this.makeCoverage(coverage);
		this.uniforms.cortexPrevious.value = this.priorCoverage;
		this.uniforms.cortexCurrent.value = this.nextCoverage;
		this.cortexBegan = this.fieldBegan;
		this.requestFrame();
	}

	setShape(shape: SpaceShape) {
		if (shape === this.shape) return;
		const previous = this.shape;
		this.shape = shape;
		this.configureInput();
		this.stopFlight();
		this.pointers.clear();
		this.gesture = undefined;
		this.grabbed = false;
		this.wheelPoint = undefined;
		this.poseBefore = this.prevOrbitPose = undefined;
		if (!this.geometry) {
			this.uniforms.brainMix.value = Number(shape === "brain");
			this.uniforms.ground.value = Number(shape === "flat" || shape === "mountain");
			return;
		}
		if (shape === "brain" && this.brainStale && this.paint) this.setPaint(this.paint);
		this.updateBounds();
		this.motion = { began: performance.now(), ground: this.uniforms.ground.value, brain: this.uniforms.brainMix.value };
		this.witness = -1;
		this.labelsPending = false;
		const active = this.paint?.selected ? this.pointIndex.get(this.paint.selected) : undefined;
		if (shape === "flat") this.reset(false);
		else if (active !== undefined) {
			this.orbit.go(this.defaultPose());
			this.focusOrbit(active, false);
		} else if (previous === "brain" || shape === "brain") {
			this.reset(true);
			if (shape === "brain") this.startTurn(580);
		} else this.reset(true);
		this.requestFrame();
	}

	private configureInput() {
		const flat = this.shape === "flat";
		this.orbit.permitEntry = this.shape === "brain";
		this.controls.enabled = flat;
		this.renderer.domElement.setAttribute("aria-label", flat
			? "知识图谱。滚轮缩放，拖动平移，右键拖动旋转，按 Home 看全图"
			: "立体知识图谱。左键转动，右键或按住 Shift 平移，滚轮缩放，双击飞到，按 Home 回全图");
	}

	private updateBounds() {
		const g = this.geometry;
		if (!g) return;
		this.terrainBounds.min.set(-terrainExtent(g.width) / 2, 0, -terrainExtent(g.depth) / 2);
		this.terrainBounds.max.set(terrainExtent(g.width) / 2, SPACE_HEIGHT + 2, terrainExtent(g.depth) / 2);
		if (this.shape === "brain") { this.orbit.bounds.copy(this.meshBounds); return; }
		const box = this.orbit.bounds.makeEmpty();
		for (let i = 0; i < g.importance.length; i++) {
			if (this.paint && !this.paint.active.has(g.ids[i]!)) continue;
			const point = this.workPoint.fromArray(g.positions, i * 3);
			point.y += 2;
			box.expandByPoint(point);
		}
		if (box.isEmpty()) box.set(this.terrainBounds.min, this.terrainBounds.max);
		if (this.shape === "mountain") {
			box.min.y = 0;
			box.max.y = SPACE_HEIGHT + 2;
		}
		if (box.max.y === box.min.y) box.expandByVector(this.workPoint.set(0, 0.01, 0));
	}

	private surfaceHit(ray: THREE.Ray, limit: number, first = false) {
		if (this.shape === "brain" && this.brainMesh) {
			if (!ray.intersectsBox(this.meshBounds)) return NO_HIT;
			this.brainSurface ??= new CortexSurface(this.brainMesh.positions, this.brainMesh.indexes);
			return this.brainSurface.intersect(ray, limit, first);
		}
		if (this.shape !== "mountain") return NO_HIT;
		const p = ray.intersectBox(this.terrainBounds, this.workPoint);
		if (!p) return NO_HIT;
		const start = this.terrainBounds.containsPoint(ray.origin) ? 0 : p.distanceTo(ray.origin);
		if (start >= limit) return NO_HIT;
		const { x, y } = this.uniforms.fieldExtent.value;
		const field = this.nextField.image.data as Float32Array;
		const gap = (t: number) => ray.at(t, this.workPoint).y - sampleSpaceTerrain(field, x, y, this.workPoint.x, this.workPoint.z);
		const step = Math.min(8, (limit - start) / 12);
		let previous = start, above = gap(previous) >= 0;
		for (let t = Math.min(limit, start + step); t > previous; t = Math.min(limit, t + step)) {
			ray.at(t, this.workPoint);
			if (!this.terrainBounds.containsPoint(this.workPoint) && this.workPoint.y > SPACE_HEIGHT + 2) return NO_HIT;
			const within = Math.abs(this.workPoint.x) <= x / 2 && Math.abs(this.workPoint.z) <= y / 2;
			const current = gap(t);
			if (above && within && current <= 0) {
				let lo = previous, hi = t;
				for (let i = 0; i < 8; i++) {
					const mid = (lo + hi) / 2;
					if (gap(mid) > 0) lo = mid; else hi = mid;
				}
				return hi;
			}
			previous = t; above = current >= 0;
			if (t === limit) break;
		}
		return NO_HIT;
	}

	private place(i: number, output: THREE.Vector3, brain = this.uniforms.brainMix.value, ground = this.uniforms.ground.value, lift = this.uniforms.lift.value) {
		const g = this.geometry!, offset = i * 3;
		output.fromArray(g.positions, offset);
		const growth = this.uniforms.growthBeat.value;
		const grow = growth >= 0 && this.paint?.beat?.nodeIds.has(g.ids[i]!)
			? ease(clamp((growth - g.levels[i]! * 0.047) / 0.19)) : 1;
		if (grow < 1) {
			output.x = THREE.MathUtils.lerp(g.parents[offset]!, output.x, grow);
			output.y = THREE.MathUtils.lerp(g.parents[offset + 1]!, output.y, grow);
			output.z = THREE.MathUtils.lerp(g.parents[offset + 2]!, output.z, grow);
		}
		if (ground > 0 && brain < 1) {
			const extent = this.uniforms.fieldExtent.value;
			const current = sampleSpaceTerrain(this.nextField.image.data as Float32Array, extent.x, extent.y, output.x, output.z);
			const previous = this.uniforms.fieldMix.value < 1 ? sampleSpaceTerrain(this.priorField.image.data as Float32Array, extent.x, extent.y, output.x, output.z) : current;
			output.y = THREE.MathUtils.lerp(output.y, THREE.MathUtils.lerp(previous, current, this.uniforms.fieldMix.value) * lift, ground);
		}
		output.y += 2;
		if (brain > 0) {
			const { parents, positions } = g.brain;
			output.set(
				THREE.MathUtils.lerp(output.x, THREE.MathUtils.lerp(parents[offset]!, positions[offset]!, grow), brain),
				THREE.MathUtils.lerp(output.y, THREE.MathUtils.lerp(parents[offset + 1]!, positions[offset + 1]!, grow), brain),
				THREE.MathUtils.lerp(output.z, THREE.MathUtils.lerp(parents[offset + 2]!, positions[offset + 2]!, grow), brain),
			);
		}
		return output;
	}

	private project(i: number) {
		const p = this.place(i, this.position).applyMatrix4(this.projection);
		p.x = (p.x + 1) * this.width / 2;
		p.y = (1 - p.y) * this.height / 2;
		return p;
	}

	private frontness(i: number) {
		const g = this.geometry!, j = i * 3;
		const point = this.facingPoint.subVectors(this.camera.position, this.facingPoint.fromArray(g.brain.positions, j));
		const { normals } = g.brain;
		return (normals[j]! * point.x + normals[j + 1]! * point.y + normals[j + 2]! * point.z) / Math.max(1, point.length());
	}

	private pick(x: number, y: number, nearest = false, surfaceOnly = false, minDepth = -1) {
		if (!this.geometry || !this.paint) return -1;
		this.projection.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse);
		const checkCortex = this.shape === "brain" && surfaceOnly && !this.brainInterior.size;
		let index = -1, best = nearest ? Infinity : (this.shape === "brain" ? 14 : 11) ** 2, depth = 1;
		for (let i = 0; i < this.geometry.importance.length; i++) {
			const id = this.geometry.ids[i]!;
			if (!this.paint.active.has(id)) continue;
			const p = this.project(i);
			if (p.z < minDepth || p.z > 1 || nearest && (p.x < 0 || p.x > this.width || p.y < 0 || p.y > this.height)) continue;
			const distance = (p.x - x) ** 2 + (p.y - y) ** 2 + (this.paint.visible.has(id) ? 0 : 10);
			if (distance > best + 0.5 || checkCortex && this.frontness(i) <= 0) continue;
			if (distance >= best - 0.5 && p.z >= depth) continue;
			if (checkCortex) {
				const { x, y } = p;
				const range = this.place(i, this.facingPoint).distanceTo(this.camera.position);
				if (range > 6 && this.surfaceHit(this.screenRay(x, y), range - 5, true) < NO_HIT) continue;
			}
			index = i; best = distance; depth = p.z;
		}
		return index;
	}

	private screenRay(x: number, y: number) {
		this.ray.set(x / this.width * 2 - 1, 1 - y / this.height * 2, 0.5).unproject(this.camera).sub(this.camera.position).normalize();
		return this.worldRay.set(this.camera.position, this.ray);
	}

	private anchor(x: number, y: number) {
		const output = new THREE.Vector3();
		const shell = this.shape !== "brain";
		const i = this.pick(x, y, false, shell);
		if (i >= 0) return this.place(i, output);
		const ray = this.screenRay(x, y);
		const distance = this.surfaceHit(ray, this.camera.far);
		if (distance < NO_HIT) return ray.at(distance, output);
		const fallback = this.pick(this.width / 2, this.height / 2, true, shell);
		if (fallback >= 0) return this.place(fallback, output);
		if (!shell) return ray.at(48, output);
		const center = this.screenRay(this.width / 2, this.height / 2);
		const centerDistance = this.surfaceHit(center, this.camera.far);
		return centerDistance < NO_HIT ? center.at(centerDistance, output) : undefined;
	}

	private zoomAnchor(x: number, y: number, closer: boolean): { point?: THREE.Vector3; passage?: true } {
		if (!closer) {
			const picked = this.anchor(x, y);
			// Avoid locking zoom-out onto an anchor right on the camera lens.
			if (picked && this.camera.position.distanceTo(picked) < this.zoomMinimum() * 1.35) {
				return { point: this.orbit.target.clone() };
			}
			return { point: picked };
		}
		if (this.shape !== "brain") return { point: this.anchor(x, y) };
		const point = new THREE.Vector3();
		const hit = this.pick(x, y);
		if (hit >= 0) return { point: this.place(hit, point) };
		const nearby = this.pointNearRay(x, y, 26, this.zoomMinimum());
		if (nearby >= 0) return { point: this.place(nearby, point) };
		const ray = this.screenRay(x, y);
		const surface = this.surfaceHit(ray, this.camera.far);
		const minDepth = surface < NO_HIT ? ray.at(surface + 12, point).project(this.camera).z : -1;
		const visible = this.pick(x, y, true, false, minDepth);
		if (visible >= 0) return { point: this.place(visible, point) };
		ray.at(surface < NO_HIT ? surface + 64 : 48, point);
		this.meshBounds.clampPoint(point, point);
		return { point, passage: true };
	}

	private pointNearRay(x: number, y: number, radius: number, minimum: number) {
		if (!this.geometry || !this.paint) return -1;
		const ray = this.screenRay(x, y);
		const ox = ray.origin.x, oy = ray.origin.y, oz = ray.origin.z;
		const dx = ray.direction.x, dy = ray.direction.y, dz = ray.direction.z;
		const limit = radius * radius;
		let best = -1, nearest = Infinity;
		const point = this.workPoint;
		for (let i = 0; i < this.geometry.importance.length; i++) {
			if (!this.paint.active.has(this.geometry.ids[i]!)) continue;
			this.place(i, point);
			const px = point.x - ox, py = point.y - oy, pz = point.z - oz;
			const along = px * dx + py * dy + pz * dz;
			if (along <= minimum || along >= nearest) continue;
			if (px * px + py * py + pz * pz - along * along > limit) continue;
			nearest = along;
			best = i;
		}
		return best;
	}

	private visibleView() {
		const g = this.geometry, paint = this.paint;
		if (!g || !paint || !paint.active.size || this.motion) return true;
		this.visibleProjection.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse);
		const visible = (i: number) => {
			if (!paint.active.has(g.ids[i]!)) return false;
			const p = this.place(i, this.position).applyMatrix4(this.visibleProjection);
			return Math.abs(p.x) <= 1.0 && Math.abs(p.y) <= 1.0 && Math.abs(p.z) < 1;
		};
		if (this.witness >= 0 && visible(this.witness)) return true;
		for (let i = 0; i < g.importance.length; i++) if (visible(i)) { this.witness = i; return true; }
		if (this.shape === "brain") {
			for (const [x, y] of [[0.5, 0.5], [0.22, 0.5], [0.78, 0.5], [0.5, 0.22], [0.5, 0.78]]) {
				if (this.surfaceHit(this.screenRay(this.width * x!, this.height * y!), this.camera.far) < NO_HIT) return true;
			}
		}
		return false;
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

	private startTurn(delay: number) {
		if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) this.turning = performance.now() + delay;
	}
	private stopTurn = () => { this.turning = undefined; };
	private stopFlight = () => { this.flight = undefined; this.orbit.stop(); this.stopTurn(); };

	private onDown = (event: PointerEvent) => {
		this.stopFlight();
		this.wheelPoint = undefined;
		const point = this.relative(event);
		const { x, y } = point;
		if (event.button === 0 && event.shiftKey && event.altKey && this.shape === "mountain") {
			event.stopImmediatePropagation();
			this.area = { from: point, to: point, pointer: event.pointerId };
			this.renderer.domElement.setPointerCapture(event.pointerId);
			this.requestFrame();
			return;
		}
		this.press = { x, y, button: event.button, pointer: event.pointerId };
		if (this.shape === "flat") {
			if (event.button !== 2 && !(event.pointerType === "touch" && !event.isPrimary)) return;
			const hit = this.pick(x, y);
			if (hit >= 0) this.place(hit, this.target);
			if (hit >= 0 || this.groundPoint(x, y, this.target)) this.controls.setOrbitPoint(this.target.x, this.target.y, this.target.z);
			return;
		}
		if (!this.geometry || ![0, 2].includes(event.button) || this.pointers.size >= 2) return;
		this.renderer.domElement.focus({ preventScroll: true });
		this.renderer.domElement.setPointerCapture(event.pointerId);
		this.pointers.set(event.pointerId, point);
		const other = [...this.pointers.values()][0]!;
		const pinch = this.pointers.size === 2;
		const { point: anchor } = this.zoomAnchor((x + other.x) / 2, (y + other.y) / 2, pinch);
		if (anchor) this.orbit.setPivot(anchor);
		this.gesture = { mode: pinch ? "pinch" : event.button === 2 || event.shiftKey ? "pan" : "orbit", at: performance.now(), moved: pinch };
		this.grabbed = this.gesture.mode === "orbit";
		this.hovered = -1;
		if (pinch || event.shiftKey) this.press = undefined;
		this.requestFrame();
	};

	private onMove = (event: PointerEvent) => {
		this.stopTurn();
		if (this.area?.pointer === event.pointerId) {
			this.area.to = this.relative(event);
			this.requestFrame();
			return;
		}
		const point = this.relative(event);
		const previous = this.pointers.get(event.pointerId), gesture = this.gesture;
		if (gesture && previous) {
			const dx = point.x - previous.x, dy = point.y - previous.y;
			if (!gesture.moved && Math.hypot(dx, dy) <= 3) return;
			gesture.moved = true;
			this.pointers.set(event.pointerId, point);
			const now = performance.now();
			if (gesture.mode === "orbit") this.orbit.orbit(dx, dy, this.height, clamp((now - gesture.at) / 1000, 0.012, 0.09));
			else if (gesture.mode === "pan") this.orbit.pan(dx, dy, this.height);
			else {
				const other = [...this.pointers.entries()].find(([id]) => id !== event.pointerId)?.[1];
				if (other) {
					const before = Math.max(8, Math.hypot(other.x - previous.x, other.y - previous.y));
					const after = Math.max(8, Math.hypot(other.x - point.x, other.y - point.y));
					this.orbit.pan(dx / 2, dy / 2, this.height);
					this.orbit.zoom(this.orbit.target, Math.log(before / after), this.zoomMinimum(), this.fitDistance(this.shape) * 3.2);
				}
			}
			gesture.at = now;
			this.requestFrame();
			return;
		}
		if (event.buttons || event.pointerType === "touch") return;
		const hit = this.pick(point.x, point.y);
		this.renderer.domElement.style.cursor = hit >= 0 ? "pointer" : "grab";
		if (hit === this.hovered) return;
		this.hovered = hit;
		this.requestFrame();
	};

	private onLeave = () => {
		this.hovered = -1;
		if (this.shape === "flat") this.press = undefined;
		this.requestFrame();
	};

	private finishGesture(pointer: number) {
		if (!this.pointers.delete(pointer)) return false;
		const moved = this.gesture?.moved ?? true;
		if (!this.gesture || performance.now() - this.gesture.at > 90) this.orbit.stop();
		this.gesture = this.pointers.size ? { mode: "orbit", moved: true, at: performance.now() } : undefined;
		this.grabbed = false;
		this.requestFrame();
		return moved;
	}

	private onCancel = (event: PointerEvent) => {
		this.finishGesture(event.pointerId);
		if (this.press?.pointer === event.pointerId) this.press = undefined;
		if (this.area?.pointer === event.pointerId) { this.area = undefined; this.requestFrame(); }
	};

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
		const moved = this.finishGesture(event.pointerId);
		const press = this.press;
		this.press = undefined;
		const { x, y } = this.relative(event);
		if (moved || !press || press.pointer !== event.pointerId || Math.hypot(press.x - x, press.y - y) > 5) return;
		const i = this.pick(x, y);
		const id = i < 0 ? null : this.geometry!.ids[i]!;
		if (press.button === 0) {
			if (this.shape !== "flat") this.lastSelected = id;
			this.callbacks.select(id);
		}
		else if (press.button === 2 && id) this.callbacks.context(id, { x, y });
	};

	private onDouble = (event: MouseEvent) => {
		if (this.shape === "flat" || !this.geometry || event.button !== 0) return;
		const { x, y } = this.relative(event);
		const i = this.pick(x, y);
		if (i < 0) { this.reset(); return; }
		const id = this.geometry.ids[i]!;
		this.lastSelected = id;
		this.callbacks.select(id);
		this.focusOrbit(i, true);
	};

	private onWheel = (event: WheelEvent) => {
		this.stopTurn();
		if (this.shape === "flat") { this.stopFlight(); return; }
		event.preventDefault();
		event.stopImmediatePropagation();
		if (!this.geometry) return;
		const { x, y } = this.relative(event);
		const now = performance.now(), previous = this.wheelPoint;
		const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.height : 1);
		if (!Number.isFinite(pixels) || pixels === 0) return;
		const closer = pixels < 0;
		const reuse = previous && previous.closer === closer && now - previous.at < 230 && Math.hypot(previous.x - x, previous.y - y) < 4
			&& !(this.shape === "brain" && closer && previous.passage && this.camera.position.distanceToSquared(previous.point) < 24 ** 2);
		const { point: picked, passage } = reuse ? previous : this.zoomAnchor(x, y, closer);
		const point = picked ?? this.orbit.target.clone();
		this.wheelPoint = { point, closer, passage, x, y, at: now };
		this.orbit.scroll(point, pixels * 0.00165, this.zoomMinimum(), this.fitDistance(this.shape) * 3.2);
		this.hovered = -1;
		this.requestFrame();
	};

	private onKey = (event: KeyboardEvent) => {
		this.stopTurn();
		if (event.key === "Home") { event.preventDefault(); this.reset(); }
		if (event.key === "Backspace" && (this.poseBefore || this.prevOrbitPose)) { event.preventDefault(); this.goBack(); }
		if (event.key === "+" || event.key === "=") this.zoom(true);
		if (event.key === "-") this.zoom(false);
	};

	private zoomMinimum() {
		const reach = this.fitDistance(this.shape) / 28;
		const floor = this.shape === "stars" ? 16 : this.shape === "mountain" ? 14 : 10;
		return Math.max(6, Math.min(floor, reach));
	}

	zoom(closer: boolean) {
		this.stopFlight();
		if (this.shape === "flat") void this.controls.dollyTo(this.controls.distance * (closer ? 0.69 : 1.45), true);
		else {
			const { point } = this.zoomAnchor(this.width / 2, this.height / 2, closer);
			this.orbit.zoom(point ?? this.orbit.target.clone(), closer ? -0.37 : 0.37, this.zoomMinimum(), this.fitDistance(this.shape) * 3.2);
		}
		this.requestFrame();
	}

	private fitDistance(shape: SpaceShape) {
		if (shape !== "brain") return this.fittedDistance;
		return Math.max(BRAIN_HEIGHT, Math.hypot(BRAIN_WIDTH, BRAIN_DEPTH) / Math.max(this.camera.aspect, 0.45)) / (2 * Math.tan(THREE.MathUtils.degToRad(23))) * 1.38;
	}

	private defaultPose(azimuth = this.shape === "brain" ? BRAIN_AZIMUTH : 0.26) {
		const center = this.orbit.bounds.getCenter(new THREE.Vector3());
		if (this.shape === "mountain" && this.geometry) center.y = SPACE_HEIGHT * 0.21;
		const position = new THREE.Vector3().setFromSphericalCoords(this.fitDistance(this.shape), ANGLE[this.shape], azimuth).add(center);
		return this.orbit.lookAt(position, center);
	}

	reset(animate = true) {
		this.stopFlight();
		this.wheelPoint = undefined;
		this.hovered = -1;
		if (this.shape === "flat") {
			this.camera.near = 0.8;
			this.camera.updateProjectionMatrix();
			void this.controls.setFocalOffset(0, 0, 0, false);
			const p = new THREE.Vector3().setFromSphericalCoords(this.fitDistance(this.shape), ANGLE.flat, 0.0001);
			void this.controls.setLookAt(p.x, p.y, p.z, 0, 0, 0, animate);
		} else this.orbit.go(this.defaultPose(), animate ? 470 : 0, animate ? this.fitDistance(this.shape) * 0.35 : 0);
		this.requestFrame();
	}

	goBack() {
		this.stopFlight();
		if (this.shape !== "flat" && this.prevOrbitPose) {
			this.orbit.go(this.prevOrbitPose, 470, this.fitDistance(this.shape) * 0.2);
			this.prevOrbitPose = undefined;
		} else if (this.poseBefore) {
			const { camera, target } = this.poseBefore;
			void this.controls.setLookAt(camera.x, camera.y, camera.z, target.x, target.y, target.z, true);
			this.poseBefore = undefined;
		}
		this.requestFrame();
	}

	private focusOrbit(i: number, close: boolean) {
		this.stopTurn();
		this.wheelPoint = undefined;
		if (!this.prevOrbitPose || !close) this.prevOrbitPose = this.orbit.pose();
		const g = this.geometry!;
		const center = this.place(i, new THREE.Vector3(), Number(this.shape === "brain"), Number(this.shape === "mountain"), 1);
		const direction = this.camera.position.clone().sub(center);
		const gap = direction.length() || 1;
		direction.multiplyScalar(1 / gap);
		const occluded = this.shape === "brain" && this.surfaceHit(this.worldRay.set(center, direction), gap - 4, true) < NO_HIT;
		if (this.shape === "brain" && !this.brainInterior.size && !occluded) {
			const normal = new THREE.Vector3().fromArray(g.brain.normals, i * 3).normalize();
			if (direction.dot(normal) < 0.3) direction.copy(normal);
			else direction.lerp(normal, 0.35).normalize();
		} else if (this.shape === "mountain") {
			direction.y = Math.max(0.65, direction.y);
			direction.normalize();
		}
		const distance = close ? (this.shape === "brain" ? 23 : 28) : clamp(this.orbit.distance * 0.8, 42, this.fitDistance(this.shape) * 0.54);
		const pose = this.orbit.lookAt(direction.multiplyScalar(distance).add(center), center);
		this.orbit.go(pose, close ? 490 : 420, Math.min(this.fitDistance(this.shape) * 0.52, this.camera.position.distanceTo(pose.position) * 0.46 + 30));
		this.requestFrame();
	}

	flyTo(id: string) {
		const index = this.pointIndex.get(id);
		if (index === undefined) return;
		if (this.shape !== "flat") { this.focusOrbit(index, false); return; }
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
		if (this.turning !== undefined && now >= this.turning) {
			const progress = clamp((now - this.turning) / BRAIN_TURN_MS);
			this.orbit.go(this.defaultPose(BRAIN_AZIMUTH - 0.12 * ease(progress)));
			if (progress === 1) this.stopTurn();
		}
		const spatial = this.shape !== "flat";
		const moving = spatial ? !this.gesture && this.orbit.update(now, delta) : this.controls.update(delta);
		// Self-heal camera if non-finite coordinates or underground clipping ever occur in 3D modes.
		if (spatial) {
			const pos = this.camera.position, tgt = this.orbit.target;
			if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)
				|| !Number.isFinite(tgt.x) || !Number.isFinite(tgt.y) || !Number.isFinite(tgt.z)) {
				this.orbit.go(this.defaultPose());
			} else if (this.shape === "mountain") {
				const extent = this.uniforms.fieldExtent.value;
				const floorY = sampleSpaceTerrain(this.nextField.image.data as Float32Array, extent.x, extent.y, pos.x, pos.z) + 5;
				if (pos.y < floorY) {
					pos.y = floorY;
					this.camera.lookAt(tgt);
					this.orbit.sync();
				}
			}
		}
		const motion = this.motion;
		if (motion) {
			const t = clamp((now - motion.began) / 560);
			this.uniforms.ground.value = THREE.MathUtils.lerp(motion.ground, Number(this.shape === "flat" || this.shape === "mountain"), ease(t));
			this.uniforms.brainMix.value = THREE.MathUtils.lerp(motion.brain, Number(this.shape === "brain"), ease(t));
			if (t === 1) this.motion = undefined;
		}
		const target = spatial ? this.position.copy(this.orbit.target) : this.controls.getTarget(this.position, false);
		const polar = this.target.subVectors(this.camera.position, target).angleTo(UP);
		this.uniforms.lift.value = spatial ? 1 : ease(clamp(polar / 0.82));
		if (this.shape === "flat" && polar > 0.14 && !motion) {
			this.shape = "mountain";
			this.configureInput();
			this.updateBounds();
			this.orbit.go({ position: this.camera.position.clone(), rotation: this.camera.quaternion.clone(), target: target.clone() });
			this.callbacks.lift();
		}
		const fieldMix = clamp((now - this.fieldBegan) / 290);
		this.uniforms.fieldMix.value = ease(fieldMix);
		const beat = this.paint?.beat;
		const progress = beat ? clamp((now - beat.began) / beat.duration) : -1;
		this.uniforms.growthBeat.value = progress;
		this.uniforms.pulsePhase.value = progress < 1 ? progress : -1;
		const mix = this.uniforms.brainMix.value;
		const growing = !!beat && progress < 1 && (beat.nodeIds.size > 0 || mix > 0 && this.hasPulse);
		const cortexMix = clamp((now - this.cortexBegan) / 360);
		this.uniforms.cortexMix.value = ease(cortexMix);
		const cortexChanging = mix > 0 && cortexMix < 1;
		this.uniforms.detail.value = clamp(Math.log(this.fitDistance(this.shape) / Math.max(this.camera.position.distanceTo(this.position), 1)) / 1.65);
		if (this.wash) this.wash.visible = this.uniforms.ground.value * this.uniforms.lift.value > 0.003;
		this.cortexDepth.visible = this.cortex.visible = this.fibers.visible = mix > 0.003;
		this.lines.visible = mix < 0.997;
		const preview = this.previewCounts.size > 0 && Boolean(this.gesture || moving || motion || flight || this.turning !== undefined);
		// Always repaint the complete graph once the camera comes to rest.
		if (preview !== this.preview || changed || moving || motion || flight || this.turning !== undefined || growing || fieldMix < 1 || cortexChanging) {
			this.camera.updateMatrixWorld();
			this.projection.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse);
			this.preview = preview;
			for (const [buffer, prefix] of this.previewCounts) {
				buffer.setDrawRange(preview ? 0 : prefix, preview ? prefix : Infinity);
			}
			const shellPreview = preview && mix > 0.003;
			const { previewIndexes, indexes } = this.brainMesh!;
			this.cortex.geometry.setDrawRange(shellPreview ? 0 : previewIndexes.length,
				shellPreview ? previewIndexes.length : indexes.length);
			// The label canvas and the camera stay in CSS pixels at full precision.
			const normal = Math.min(window.devicePixelRatio || 1, 1.6);
			const ratio = shellPreview ? Math.min(normal, this.software ? 0.52 : 1) : normal;
			if (ratio !== this.renderer.getPixelRatio()) {
				this.uniforms.pixelRatio.value = ratio;
				this.renderer.setPixelRatio(ratio);
			}
			this.updateBrainInterior();
			this.renderer.render(this.scene, this.camera);
			this.drawLabels();
			if (shellPreview) this.dueCanvas.hidden = true;
			else this.drawDueRims();
			if (this.drawCalls !== this.renderer.info.render.calls) {
				this.drawCalls = this.renderer.info.render.calls;
				this.host.dataset.drawCalls = String(this.drawCalls);
			}
			if (!this.host.dataset.firstFrame) {
				this.host.dataset.firstFrame = String(performance.now());
				this.callbacks.ready();
			}
		} else if (this.shape === "brain" && this.labelsPending) this.drawLabels();
		if (!this.frame && ((this.preview && !this.gesture) || moving || this.motion || this.flight || this.turning !== undefined || growing || fieldMix < 1 || cortexChanging || this.shape === "brain" && this.labelsPending)) this.frame = requestAnimationFrame(this.draw);
	};

	private drawDueRims() {
		const opacity = this.uniforms.brainMix.value;
		const canvas = this.dueCanvas, context = this.dueContext;
		const visible = opacity > 0.5 && this.duePoints.length > 0 && !!this.paint;
		canvas.hidden = !visible;
		if (!visible) return;
		context.clearRect(0, 0, this.width, this.height);
		context.strokeStyle = palette(this.paint!.dark).amber;
		context.lineWidth = 1.15;
		context.beginPath();
		const g = this.geometry!, paint = this.paint!;
		const detail = this.uniforms.detail.value;
		const spacing = detail > 0.44 ? 14 : 21;
		const occupied = new Set<number>();
		const columns = Math.ceil(this.width / spacing);
		for (const index of this.duePoints) {
			const p = this.project(index), id = g.ids[index]!;
			if (p.z < -1 || p.z > 1 || p.x < 0 || p.x >= this.width || p.y < 0 || p.y >= this.height || !paint.visible.has(id) && paint.selected !== id) continue;
			const bucket = Math.floor(p.y / spacing) * columns + Math.floor(p.x / spacing);
			if (occupied.has(bucket) && id !== paint.selected) continue;
			occupied.add(bucket);
			const radius = 5.3 + detail * 3.6 + (paint.states.get(id)?.mastery ?? 0) * (1.5 + detail);
			context.moveTo(p.x + radius, p.y);
			context.arc(p.x, p.y, radius, 0, Math.PI * 2);
		}
		context.stroke();
	}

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

	setLabelObstacles(boxes: LabelBox[]) {
		const layout = this.host.closest(".lh-graph-layout");
		if (layout) {
			const { left, top } = this.host.getBoundingClientRect();
			const controls = layout.querySelectorAll(
				'[data-testid="graph-tools-panel"], [data-testid="graph-mobile-toolbar"], [data-testid^="terrain-timeline"], [data-testid="graph-node-detail"], [data-testid="graph-region-sidebar"], :scope > .lh-no-drag > :is([role="group"], select, button)',
			);
			for (const control of controls) {
				const { x, y, width, height } = control.getBoundingClientRect();
				if (width && height) boxes.push({ x: x - left, y: y - top, w: width, h: height });
			}
		}
		if (boxes.length === this.labelObstacles.length && boxes.every(({ x, y, w, h }, index) => {
			const previous = this.labelObstacles[index]!;
			return x === previous.x && y === previous.y && w === previous.w && h === previous.h;
		})) return;
		this.labelObstacles = boxes;
		this.requestFrame();
	}

	private insetBox(): LabelBox | undefined {
		if (this.width < 630 || this.height < 350) return;
		return { x: 14, y: this.height - 85 - (this.shape === "brain" ? 157 : 68), w: 140, h: 85 };
	}

	private drawLabels() {
		const context = this.context;
		context.clearRect(0, 0, this.width, this.height);
		const g = this.geometry, paint = this.paint;
		if (!g || !paint) return;
		const ink = palette(paint.dark), detail = this.uniforms.detail.value;
		const inset = this.insetBox();
		const obstacles = this.shape === "flat" ? [] : inset ? [...this.labelObstacles, inset] : this.labelObstacles;
		const coversControl = (x: number, y: number, w: number, h: number) => obstacles.some(box =>
			x < box.x + box.w + 5 && x + w > box.x - 5 && y < box.y + box.h + 5 && y + h > box.y - 5);
		if (this.shape === "brain") {
			this.drawBrainLabels(paint, ink, detail, coversControl);
			if (inset) this.drawInset(ink, inset);
			this.drawPivot(ink);
			return;
		}
		delete this.host.dataset.labelMode;
		delete this.host.dataset.labelCandidates;
		this.drawFocusedChain(ink.selectInk, detail, g.importance.length);
		const boxes = this.labelBoxes;
		const safe = computeSpaceLabelSafeRect(this.width, this.height);
		const limit = this.width < 640 ? 8 : this.width < 1024 ? 18 : boxes.length;
		const selected = paint.selected ? this.pointIndex.get(paint.selected) ?? -1 : -1;
		let placed = 0;
		context.save();
		context.beginPath();
		context.rect(safe.left, safe.top, safe.right - safe.left, safe.bottom - safe.top);
		context.clip();
		const threshold = detail > 0.63 ? 0 : detail > 0.36 ? 4 : 18;
		const detailAlpha = ease(clamp((detail - 0.14) / 0.33));
		const place = (side: number, p: Point2, w: number, h: number, plaque: boolean, gap: number) => {
			const x = p.x + (side < 2 ? -w / 2 : side === 2 ? 12 : -w - 12);
			const y = p.y + (plaque ? (side === 0 ? -h - gap : side === 1 ? 13 : -h / 2) : (side === 0 ? 11 : side === 1 ? -h - 12 : -9));
			if (x < safe.left || y < safe.top || x + w > safe.right || y + h > safe.bottom || coversControl(x, y, w, h)) return undefined;
			for (let j = 0; j < placed; j++) {
				const b = boxes[j]!;
				if (x < b.x + b.w && x + w > b.x && y < b.y + b.h && y + h > b.y) return undefined;
			}
			return { x, y };
		};
		for (let i = 0; i < (this.preview ? Math.min(768, this.labelQueue.length) : this.labelQueue.length) + 2 && placed < limit; i++) {
			const rule = i < 2 ? LABEL_NEAR : this.labelRules[i - 2]!;
			if (rule === LABEL_DETAIL && (detailAlpha < 0.03 || (g.importance[this.labelQueue[i - 2]!.point] ?? 0) < threshold)) continue;
			const label = i === 0 ? g.labels[selected] : i === 1 ? g.labels[this.hovered] : this.labelQueue[i - 2];
			if (!label || (i === 1 && this.hovered === selected)) continue;
			const { id, point, name, kind } = label;
			const mandatory = i < 2;
			if (!mandatory && (point === selected || point === this.hovered)) continue;
			if (mandatory && kind === "node" && !paint.active.has(id)) continue;
			const region = kind === "node" ? undefined : this.regionDetails.get(point);
			if (kind !== "node" && !region) continue;
			const peak = kind !== "node" && this.shape === "mountain" && this.peaks.has(point);
			const plaque = kind === "continent" || peak;
			const alpha = kind === "continent" ? 1 - ease(clamp((detail - 0.18) / 0.45))
				: peak ? 1 - 0.65 * ease(clamp((detail - 0.60) / 0.40))
				: kind === "plate" ? ease(clamp(detail / 0.24)) * (1 - ease(clamp((detail - 0.62) / 0.28)))
					: rule === LABEL_NEAR ? 1 : rule === LABEL_HUB ? 0.68 : detailAlpha;
			if (alpha < 0.03) continue;
			const p = this.project(peak ? region!.peak : point);
			if (p.z < -1 || p.z > 1 || p.x < safe.left - 16 || p.x > safe.right + 16 || p.y < safe.top - 16 || p.y > safe.bottom + 16) continue;
			const strong = kind === "plate" || rule === LABEL_NEAR;
			const plaqueGap = kind === "continent" && this.shape === "stars" ? 54 : 23;
			const slot = kind === "node" && !mandatory ? point * 2 + Number(strong) : -1;
			if (slot >= 0) {
				// Most labels in a crowded view have no room even at their minimum width.
				const least = this.labelWidths[slot] || 12;
				let room = false;
				for (let side = 0; side < 4 && !room; side++) room = !!place(side, p, least, 18, false, plaqueGap);
				if (!room) continue;
			}
			const font = plaque ? "600 14px" : strong ? "600 12px" : "400 11px";
			const family = "system-ui, 'Microsoft YaHei', sans-serif";
			context.font = `${font} ${family}`;
			const text = kind === "continent" ? (name.endsWith("大陆") ? name : `${name}大陆`)
				: peak ? `${name}主峰` : region ? `${name} · ${region.count}` : name;
			const shown = mandatory || text.length <= 32 ? text : `${text.slice(0, 31)}…`;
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
			if (slot >= 0) this.labelWidths[slot] = w;
			for (let side = 0; side < 4; side++) {
				const spot = place(side, p, w, h, plaque, plaqueGap);
				if (!spot) continue;
				const { x, y } = spot;
				const box = boxes[placed++]!;
				box.x = x; box.y = y; box.w = w; box.h = h;
				context.globalAlpha = alpha * (!paint.selected || this.cone.has(id) || mandatory || plaque ? 1 : this.selectedPlate.has(id) ? 0.76 : 0.40);
				context.textBaseline = "middle"; context.lineWidth = 0.6;
				context.fillStyle = ink.paper;
				const labelDomain = label.domain ?? (kind === "node" ? g.domains[point] ?? 0 : 0);
				const sourceColor = paint.ink === "source" && kind === "node" ? this.sourceColors.get(paint.sources.get(id) ?? "") : undefined;
				const labelInk = id === paint.selected ? ink.selectInk : sourceColor ?? (labelDomain ? domainHexColor(labelDomain, ink, paint.dark) : ink.text);
				context.strokeStyle = id === paint.selected ? ink.selectInk : sourceColor ?? (labelDomain ? domainHexColor(labelDomain, ink, paint.dark) : ink.fogInk);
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
		context.restore();
		context.globalAlpha = 1;
		if (this.labelCount !== placed) {
			this.labelCount = placed;
			this.host.dataset.labels = String(this.labelCount);
		}
		if (inset) this.drawInset(ink, inset);
		this.drawPivot(ink);
		if (this.area) {
			const { from, to } = this.area;
			context.strokeStyle = ink.selectInk;
			context.setLineDash([4, 3]);
			context.strokeRect(from.x, from.y, to.x - from.x, to.y - from.y);
			context.setLineDash([]);
		}
	}

	private drawPivot(ink: ReturnType<typeof palette>) {
		if (!this.grabbed) return;
		const p = this.position.copy(this.orbit.target).applyMatrix4(this.projection);
		if (p.z < -1 || p.z > 1) return;
		const context = this.context;
		context.globalAlpha = 0.55;
		context.strokeStyle = ink.ridge;
		context.fillStyle = ink.paper;
		context.lineWidth = 1.2;
		context.beginPath();
		context.arc((p.x + 1) * this.width / 2, (1 - p.y) * this.height / 2, 4, 0, Math.PI * 2);
		context.fill(); context.stroke();
		context.globalAlpha = 1;
	}

	private cortexLabelVisible(index: number) {
		const sight = this.cortexSight, offset = index * 5;
		const direction = this.place(index, this.facingPoint).sub(this.camera.position);
		const depth = direction.length();
		if (depth <= 6) return true;
		direction.multiplyScalar(1 / depth);
		const previous = sight[offset + 3]!;
		if (previous && Math.abs(previous - depth) <= Math.max(5, depth * 0.14) &&
			direction.x * sight[offset]! + direction.y * sight[offset + 1]! + direction.z * sight[offset + 2]! > 0.9982) return sight[offset + 4] === 1;
		if (this.sightBudget <= 0) {
			this.labelsPending = true;
			return false;
		}
		this.sightBudget--;
		const visible = this.surfaceHit(this.worldRay.set(this.camera.position, direction), depth - 5, true) === NO_HIT;
		sight[offset] = direction.x; sight[offset + 1] = direction.y; sight[offset + 2] = direction.z;
		sight[offset + 3] = depth; sight[offset + 4] = Number(visible);
		return visible;
	}

	private updateBrainInterior() {
		this.brainInterior.clear();
		this.uniforms.cortexWindow.value.set(0, 0);
		if (this.shape !== "brain" || this.uniforms.brainMix.value < 0.99) return;
		const skin = this.surfaceHit(this.screenRay(this.width / 2, this.height / 2), BRAIN_WIDTH * 0.13);
		const atSurface = skin < NO_HIT;
		if (!atSurface && this.uniforms.detail.value < BRAIN_CLOSE_DETAIL) return;
		const { near, far } = this.camera;
		let nearest = Infinity;
		for (const { point } of this.brainLabels) {
			const p = this.project(point);
			if (p.z < -1 || p.z > 1 || p.x < 0 || p.x > this.width || p.y < 0 || p.y > this.height) continue;
			if (!atSurface && this.brainInterior.size === BRAIN_CLOSE_POINTS) {
				this.brainInterior.clear();
				return;
			}
			const depth = (near * far) / (far - (p.z + 1) / 2 * (far - near));
			this.brainInterior.set(point, { x: p.x, y: p.y, depth });
			nearest = Math.min(nearest, depth);
		}
		if (this.brainInterior.size) this.uniforms.cortexWindow.value.set(Math.min(skin, nearest) + BRAIN_WIDTH * 0.11, BRAIN_WIDTH * 0.38);
	}

	private drawBrainLabels(paint: SpacePaint, ink: ReturnType<typeof palette>, detail: number, coversControl: (x: number, y: number, w: number, h: number) => boolean) {
		const context = this.context, g = this.geometry!;
		this.labelsPending = false;
		// Advance the occlusion work across frames. An unresolved label waits for its surface check.
		this.sightBudget = this.preview ? 16 : 88;
		const interior = this.brainInterior.size > 0;
		const mode = interior ? "interior" : detail >= 0.34 ? "nodes" : "regions";
		if (this.host.dataset.labelMode !== mode) this.host.dataset.labelMode = mode;
		if (interior) this.host.dataset.labelCandidates = String(this.brainInterior.size);
		else delete this.host.dataset.labelCandidates;
		const words = Math.ceil(this.width / (12 * 32)), rows = Math.ceil(this.height / 12);
		if (this.brainLabelCells.length !== words * rows) this.brainLabelCells = new Uint32Array(words * rows);
		else this.brainLabelCells.fill(0);
		const cells = this.brainLabelCells;
		const limits = brainLabelLimits(this.width);
		const safe = computeSpaceLabelSafeRect(this.width, this.height);
		let placed = 0;
		const fits = (x: number, y: number, width: number, height: number, mark: boolean) => {
			const pad = mark ? 0 : limits.margin;
			const left = Math.max(0, Math.floor((x - pad) / 12));
			const right = Math.min(words * 32 - 1, Math.floor((x + width + pad) / 12));
			const top = Math.max(0, Math.floor((y - pad) / 12));
			const bottom = Math.min(rows - 1, Math.floor((y + height + pad) / 12));
			const first = left >>> 5, last = right >>> 5;
			const leftMask = -1 << (left & 31), rightMask = -1 >>> (31 - (right & 31));
			// Test or mark up to 32 of the existing 12-pixel cells at once.
			for (let word = first; word <= last; word++) {
				const mask = (word === first ? leftMask : -1) & (word === last ? rightMask : -1);
				for (let row = top; row <= bottom; row++) {
					const i = row * words + word;
					if (mark) cells[i] = cells[i]! | mask;
					else if (cells[i]! & mask) return false;
				}
			}
			return true;
		};
		const family = "system-ui, 'Microsoft YaHei', sans-serif";
		context.save();
		context.beginPath();
		context.rect(safe.left, safe.top, safe.right - safe.left, safe.bottom - safe.top);
		context.clip();
		const display = (label: SpaceGeometry["labels"][number], index: number, priority: boolean, hover = false) => {
			if (!hover && placed >= limits.maxLabels) return;
			const close = this.brainInterior.get(index);
			const facing = close || hover ? 1 : this.frontness(index);
			if (facing <= 0) return;
			const p = close ?? this.project(index), px = p.x, py = p.y;
			if ("z" in p && (p.z < -1 || p.z > 1)) return;
			if (px < safe.left - 12 || px > safe.right + 12 || py < safe.top - 12 || py > safe.bottom + 12) return;
			const region = label.kind !== "node";
			const text = region ? `${label.name} · ${this.regionDetails.get(label.point)!.count} 个神经元` : label.name;
			const compact = this.width < 640;
			const font = `${region || priority ? 600 : 400} ${region ? (compact ? 11 : 13) : (compact ? 11 : 12)}px ${family}`;
			const key = `${font}:${text}`;
			let metric = this.brainMetrics.get(key);
			if (!metric) {
				context.font = font;
				metric = { text, width: context.measureText(text).width };
				this.brainMetrics.set(key, metric);
			}
			const safeWidth = Math.max(0, safe.right - safe.left);
			const cap = hover || label.id === paint.selected ? Math.min(safeWidth, Math.max(limits.maxWidth, 220)) : limits.maxWidth;
			const width = Math.min(metric.width + 12, safeWidth, cap), height = region ? (compact ? 20 : 22) : 18;
			if (width < 12 || safe.bottom - safe.top < height) return;
			const placeLabel = (dx: number, dy: number, leader: boolean) => {
				const rawX = px + dx;
				const rawY = py + dy;
				const x = hover ? clamp(rawX, safe.left, safe.right - width) : rawX;
				const y = hover ? clamp(rawY, safe.top, safe.bottom - height) : rawY;
				if (!isLabelBoxInSafeRect({ x, y, w: width, h: height }, safe)) return false;
				if (!hover && !fits(x, y, width, height, false)) return false;
				if (coversControl(x, y, width, height)) return false;
				if (!close && !hover && !this.cortexLabelVisible(index)) return true;
				fits(x, y, width, height, true);
				const emphasized = label.id === paint.selected || hover;
				const domain = label.domain ?? g.domains[index] ?? 0;
				const sourceColor = paint.ink === "source" && !region ? this.sourceColors.get(paint.sources.get(label.id) ?? "") : undefined;
				const color = emphasized ? ink.selectInk : sourceColor ?? (domain ? domainHexColor(domain, ink, paint.dark) : ink.text);
				const window = this.uniforms.cortexWindow.value;
				context.globalAlpha = hover ? 1 : close ? 1 - 0.42 * ease(clamp((close.depth - window.x) / (BRAIN_DEPTH * 0.72)))
					: (0.35 + 0.65 * ease(clamp(facing / 0.38))) * (!paint.selected || priority || region ? 1 : 0.36);
				context.fillStyle = ink.paper;
				context.strokeStyle = emphasized || domain || sourceColor ? color : ink.fogInk;
				context.lineWidth = emphasized ? 1 : 0.65;
				if (region || leader) {
					context.beginPath(); context.moveTo(px, py);
					context.lineTo(clamp(px, x + 3, x + width - 3), clamp(py, y + 3, y + height - 3)); context.stroke();
				}
				context.beginPath(); context.roundRect(x, y, width, height, 4); context.fill(); context.stroke();
				context.fillStyle = color;
				context.font = font; context.textBaseline = "middle"; context.textAlign = "left";
				context.fillText(metric.text, x + 6, y + height / 2, width - 12);
				placed++;
				return true;
			};
			for (let attempt = 0; attempt < (!close && (priority || region) ? 24 : 4); attempt++) {
				const side = attempt % 4, tier = Math.floor(attempt / 4), spread = 9 + tier * 18;
				const dx = side < 2 ? -width / 2 : side === 2 ? spread : -width - spread;
				const dy = side === 0 ? spread : side === 1 ? -height - spread : -height / 2 + (tier % 2 ? tier : -tier) * 13;
				if (placeLabel(dx, dy, tier > 0)) return;
			}
			if (close) {
				// Search outward from the point so displaced labels keep short leaders.
				const rings = this.brainInterior.size > BRAIN_CLOSE_POINTS ? 4 : 7;
				for (let ring = 1; ring <= rings; ring++) {
					for (let offset = -ring; offset <= ring; offset++) {
						if (placeLabel(-width / 2 + offset * 24, 9 + ring * 22, true) ||
							placeLabel(-width / 2 + offset * 24, -height - 9 - ring * 22, true)) return;
					}
					for (let offset = 1 - ring; offset < ring; offset++) {
						if (placeLabel(9 + ring * 24, -height / 2 + offset * 22, true) ||
							placeLabel(-width - 9 - ring * 24, -height / 2 + offset * 22, true)) return;
					}
				}
			}
		};
		if (mode !== "regions") {
			let remaining = this.preview && !interior ? 512 : Infinity;
			for (const label of this.brainLabels) {
				if (placed >= limits.maxLabels || remaining-- <= 0) break;
				if (label.point === this.hovered || interior && !this.brainInterior.has(label.point)) continue;
				const linked = label.id === paint.selected || this.near.has(label.id) || this.cone.has(label.id);
				display(label, label.point, linked);
			}
		} else {
			for (const label of this.brainRegions) {
				const anchor = this.project(label.point), x = anchor.x, y = anchor.y;
				let best = -1, score = -Infinity;
				const members = label.members!;
				const step = this.preview ? Math.max(1, Math.ceil(members.length / 32)) : 1;
				for (let offset = 0; offset < members.length; offset += step) {
					const i = members[offset]!;
					if (!paint.active.has(g.ids[i]!)) continue;
					const face = this.frontness(i);
					if (face <= 0.08) continue;
					const p = this.project(i);
					if (p.z < -1 || p.z > 1 || p.x < 0 || p.x > this.width || p.y < 0 || p.y > this.height) continue;
					const value = face - Math.hypot(p.x - x, p.y - y) / Math.max(1, Math.min(this.width, this.height)) * 2;
					if (value <= score) continue;
					if (!this.cortexLabelVisible(i)) continue;
					best = i; score = value;
				}
				if (best >= 0) display(label, best, true);
			}
		}
		if (this.hovered >= 0) display(g.labels[this.hovered]!, this.hovered, true, true);
		context.restore();
		context.globalAlpha = 1;
		if (this.labelCount !== placed) {
			this.labelCount = placed;
			this.host.dataset.labels = String(placed);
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

	private drawInset(ink: ReturnType<typeof palette>, { x, y, w: width, h: height }: LabelBox) {
		const context = this.context, g = this.geometry!;
		const brain = this.shape === "brain";
		context.fillStyle = ink.paper; context.strokeStyle = ink.ridge; context.lineWidth = 0.75;
		context.beginPath(); context.roundRect(x, y, width, height, 6); context.fill(); context.stroke();
		context.save(); context.clip();
		context.drawImage(this.inset, x, y, width, height);
		const scale = Math.min(120 / g.width, 67.5 / g.depth);
		const corners = [[0, 0], [this.width, 0], [this.width, this.height], [0, this.height]];
		context.strokeStyle = ink.selectInk; context.fillStyle = ink.selectInk; context.lineWidth = 1;
		context.beginPath();
		if (brain) {
			let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
			const stride = Math.max(1, Math.floor(g.importance.length / 300));
			for (let i = 0; i < g.importance.length; i += stride) {
				if (!this.paint!.active.has(g.ids[i]!)) continue;
				const point = this.project(i);
				if (point.z < -1 || point.z > 1 || point.x < 0 || point.x > this.width || point.y < 0 || point.y > this.height) continue;
				const px = x + width / 2 + g.positions[i * 3]! * scale;
				const py = y + height / 2 + g.positions[i * 3 + 2]! * scale;
				left = Math.min(left, px); right = Math.max(right, px);
				top = Math.min(top, py); bottom = Math.max(bottom, py);
			}
			if (Number.isFinite(left)) context.rect(left - 2, top - 2, right - left + 4, bottom - top + 4);
		} else {
			for (const [i, [px, py]] of corners.entries()) {
				if (!this.groundPoint(px!, py!, this.position)) {
					if (this.shape === "flat") this.controls.getTarget(this.position, false);
					else this.position.copy(this.orbit.target);
					this.position.x += (i === 0 ? -1 : 1) * g.width * 2; this.position.z -= g.depth * 2;
				}
				const mx = x + width / 2 + this.position.x * scale, my = y + height / 2 + this.position.z * scale;
				if (i === 0) context.moveTo(mx, my); else context.lineTo(mx, my);
			}
		}
		context.closePath();
		context.globalAlpha = 0.12; context.fill(); context.globalAlpha = 1; context.stroke();
		context.restore();
	}

	private disposeGeometry() {
		for (const object of [this.points, this.lines, this.wash, this.cortex, this.fibers]) {
			this.scene.remove(object); object.geometry.dispose(); object.material.dispose();
		}
		this.scene.remove(this.cortexDepth);
		this.cortexDepth.material.dispose();
	}

	getCamera(): SpaceCamera | undefined {
		if (!this.geometry) return undefined;
		if (this.shape !== "flat") return { position: this.camera.position.toArray(), target: this.orbit.target.toArray(), orientation: this.camera.quaternion.toArray() };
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
			for (const data of new Set([this.emptyField, this.priorField, this.nextField, this.emptyCoverage, this.priorCoverage, this.nextCoverage])) data.dispose();
			this.renderer.dispose();
			this.renderer.forceContextLoss();
		};
		if (this.shadersReady) release();
		else void this.compiling.then(release);
	}
}
