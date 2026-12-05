import type { CanvasColors } from "./graph-canvas.ts";
// eslint-disable-next-line import/no-restricted-paths
import { GRAPH_STAR_INK } from "../src/core/graph-star-kernel.ts";

const camera = `
uniform vec3 u_camera;
uniform vec2 u_view;
vec4 project(vec2 point) {
	vec2 ndc = point / u_view * 2.0 - 1.0;
	return vec4(ndc.x, -ndc.y, 0.0, 1.0);
}
vec2 screen(vec2 point) { return point * u_camera.z + u_camera.xy; }
`;

const nodeVertex = `#version 300 es
layout(location = 0) in vec4 a_position; // x, y, radius, brightness
layout(location = 1) in vec3 a_style; // stage, flags, opacity
${camera}
out vec2 local;
flat out vec4 style;
flat out float radius;
void main() {
	vec2 corner = vec2((gl_VertexID & 1) == 0 ? -1.0 : 1.0, gl_VertexID < 2 ? -1.0 : 1.0);
	radius = a_position.z * u_camera.z;
	local = corner * (radius * 1.38 + 7.0);
	style = vec4(a_style, a_position.w);
	gl_Position = project(screen(a_position.xy) + local);
}
`;

const nodeFragment = `#version 300 es
precision highp float;
precision highp int;
in vec2 local;
flat in vec4 style;
flat in float radius;
uniform vec3 u_ink, u_quiet, u_warning, u_error, u_selection;
uniform float u_halo;
out vec4 ink;
float aa;
float disk(float d, float r) { return 1.0 - smoothstep(r - aa, r + aa, d); }
float ring(float d, float r, float w) { return disk(abs(d-r), w * 0.5); }
void over(vec3 color, float alpha) {
	ink = vec4(color * alpha, alpha) + ink * (1.0 - alpha);
}
void main() {
	float d = length(local);
	aa = max(0.01, 0.55 * length(fwidth(local)));
	int stage = int(style.x);
	int flags = int(style.y);
	float brightness = style.w;
	bool highlighted = (flags & 8) != 0;
	ink = vec4(0.0);
	if (highlighted) over(u_selection, u_halo * ring(d, radius, 12.0));
	if (stage != 2) {
		over(stage == 1 ? u_quiet : u_ink, disk(d, radius) * brightness * (stage == 3 ? ${GRAPH_STAR_INK.seenDiskOpacity} : 1.0));
	}
	if (stage == 2 || stage == 4) {
		float glow = stage == 2 ? ${GRAPH_STAR_INK.frontierGlow} : brightness;
		over(u_ink, glow * ${GRAPH_STAR_INK.glowOpacity} * ring(d, radius, 1.0 + glow * ${GRAPH_STAR_INK.glowWidth.toFixed(1)}));
	}
	if (stage == 2 || stage == 3) {
		over(u_ink, (0.42 + brightness * 0.62) * ring(d, radius, stage == 3 ? 1.55 : 1.25));
	}
	if (stage == 1) over(u_quiet, 0.30 * ring(d, radius, 0.8));
	if ((flags & 1) != 0) over(u_warning, 0.88 * ring(d, radius * ${GRAPH_STAR_INK.dueRadius}, 1.45));
	if ((flags & 2) != 0) over(u_warning, 0.64 * ring(d, radius * ${GRAPH_STAR_INK.masteredRadius}, 0.9));
	if ((flags & 4) != 0) over(u_error, disk(length(local - vec2(0.85, -0.85) * radius), radius * 0.31));
	if (highlighted) over(u_selection, ring(d, radius, 2.0));
	ink *= style.z;
}
`;

const edgeVertex = `#version 300 es
layout(location = 0) in vec4 a_shaft;
layout(location = 1) in vec4 a_head; // tip, signed normal of the arrowhead
layout(location = 2) in float a_style;
${camera}
uniform float u_width;
uniform vec3 u_ink, u_quiet;
uniform float u_quietAlpha, u_dim;
flat out vec4 color;
out vec2 local;
flat out vec2 capsule;
const vec2 quad[6] = vec2[6](vec2(0,-1), vec2(0,1), vec2(1,-1), vec2(1,-1), vec2(0,1), vec2(1,1));
void main() {
	float width = a_style == 2.0 ? max(1.7, u_width * 1.35) : a_style == 1.0 ? u_width * 1.18 : u_width;
	float alpha = a_style == 2.0 ? 0.88 : (a_style == 1.0 ? 0.76 : u_quietAlpha) * u_dim;
	color = vec4(a_style == 0.0 ? u_quiet : u_ink, alpha);
	vec2 a = screen(a_shaft.xy), b = screen(a_shaft.zw);
	vec2 tip = screen(a_head.xy);
	capsule = vec2(length(b-a), width * 0.5);
	local = vec2(0.0);
	vec2 point;
	if (gl_VertexID < 6) {
		vec2 dir = capsule.x > 0.0 ? (b-a) / capsule.x : vec2(1,0);
		vec2 q = quad[gl_VertexID];
		float pad = capsule.y + 1.0;
		local = vec2(mix(-pad, capsule.x+pad, q.x), q.y * pad);
		point = a + dir * local.x + vec2(-dir.y, dir.x) * local.y;
	} else {
		point = gl_VertexID == 6 ? tip : b + a_head.zw * u_camera.z * (gl_VertexID == 7 ? 1.0 : -1.0);
	}
	gl_Position = project(point);
}
`;

const edgeFragment = `#version 300 es
precision highp float;
flat in vec4 color;
in vec2 local;
flat in vec2 capsule;
out vec4 ink;
void main() {
	float distance = length(vec2(local.x - clamp(local.x, 0.0, capsule.x), local.y));
	float aa = max(0.01, 0.55 * length(fwidth(local)));
	float alpha = color.a * (1.0 - smoothstep(capsule.y-aa, capsule.y+aa, distance));
	ink = vec4(color.rgb * alpha, alpha);
}
`;

interface Instances {
	program: WebGLProgram;
	vao: WebGLVertexArrayObject;
	buffer: WebGLBuffer;
	uniforms: Record<string, WebGLUniformLocation | null>;
	count: number;
}

function makeInstances(gl: WebGL2RenderingContext, vertex: string, fragment: string, sizes: number[]): Instances {
	const program = gl.createProgram();
	const shaders = [gl.createShader(gl.VERTEX_SHADER), gl.createShader(gl.FRAGMENT_SHADER)];
	for (const [i, shader] of shaders.entries()) {
		if (!shader) throw new Error("Graph shader unavailable");
		gl.shaderSource(shader, i === 0 ? vertex : fragment);
		gl.compileShader(shader);
		if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
			const reason = gl.getShaderInfoLog(shader);
			for (const item of shaders) gl.deleteShader(item);
			gl.deleteProgram(program);
			throw new Error(reason || "Graph shader compile failed");
		}
		gl.attachShader(program, shader);
		gl.deleteShader(shader);
	}
	gl.linkProgram(program);
	if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
		const reason = gl.getProgramInfoLog(program);
		gl.deleteProgram(program);
		throw new Error(reason || "Graph shader link failed");
	}
	const vao = gl.createVertexArray();
	const buffer = gl.createBuffer();
	gl.bindVertexArray(vao);
	gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
	const stride = sizes.reduce((sum, size) => sum + size, 0) * 4;
	let offset = 0;
	for (const [location, size] of sizes.entries()) {
		gl.enableVertexAttribArray(location);
		gl.vertexAttribPointer(location, size, gl.FLOAT, false, stride, offset);
		gl.vertexAttribDivisor(location, 1);
		offset += size * 4;
	}
	return { program, vao, buffer, uniforms: {}, count: 0 };
}


interface GraphFrame {
	x: number;
	y: number;
	k: number;
	width: number;
	height: number;
	edgeWidth: number;
	quietAlpha: number;
	dim: number;
	colors: CanvasColors;
}

export class GraphWebGL {
	private gl?: WebGL2RenderingContext;
	private layers?: { edges: Instances; nodes: Instances };

	constructor(private readonly canvas: HTMLCanvasElement, private readonly invalidate: () => void) {
		canvas.addEventListener("webglcontextlost", this.lost);
		canvas.addEventListener("webglcontextrestored", this.restored);
		this.initialize();
	}

	private initialize() {
		try {
			const gl = this.canvas.getContext("webgl2", { alpha: true, antialias: false, depth: false, stencil: false });
			if (!gl || gl.isContextLost()) return;
			this.gl = gl;
			const edges = makeInstances(gl, edgeVertex, edgeFragment, [4, 4, 1]);
			this.layers = { edges, nodes: edges };
			this.layers.nodes = makeInstances(gl, nodeVertex, nodeFragment, [4, 3]);
			gl.enable(gl.BLEND);
			gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
		} catch {
			this.release();
		}
	}

	get available(): boolean {
		return !!this.layers && !this.gl!.isContextLost();
	}

	private lost = (event: Event) => {
		event.preventDefault();
		this.layers = undefined;
		this.invalidate();
	};

	private restored = () => {
		this.initialize();
		this.invalidate();
	};

	upload(nodes: Float32Array<ArrayBuffer>, edges: Float32Array<ArrayBuffer>) {
		const gl = this.gl!, layers = this.layers!;
		for (const [layer, values, stride] of [[layers.nodes, nodes, 7], [layers.edges, edges, 9]] as const) {
			gl.bindBuffer(gl.ARRAY_BUFFER, layer.buffer);
			gl.bufferData(gl.ARRAY_BUFFER, values, gl.DYNAMIC_DRAW);
			layer.count = values.length / stride;
			layer.uniforms = {};
		}
	}

	draw(frame: GraphFrame) {
		const gl = this.gl!, { nodes, edges } = this.layers!;
		gl.viewport(0, 0, this.canvas.width, this.canvas.height);
		gl.clear(gl.COLOR_BUFFER_BIT);
		const { colors } = frame;
		for (const [layer, primitive, vertices] of [[edges, gl.TRIANGLES, 9], [nodes, gl.TRIANGLE_STRIP, 4]] as const) {
			if (!layer.count) continue;
			gl.useProgram(layer.program);
			gl.bindVertexArray(layer.vao);
			const uniform = (name: string) => name in layer.uniforms ? layer.uniforms[name]!
				: (layer.uniforms[name] = gl.getUniformLocation(layer.program, name));
			const color = (name: string, hex: string) => {
				const rgb = Number.parseInt(hex.slice(1), 16);
				gl.uniform3f(uniform(name), (rgb >> 16) / 255, ((rgb >> 8) & 255) / 255, (rgb & 255) / 255);
			};
			gl.uniform3f(uniform("u_camera"), frame.x, frame.y, frame.k);
			gl.uniform2f(uniform("u_view"), frame.width, frame.height);
			color("u_ink", colors.node);
			color("u_quiet", colors.edge);
			if (layer === edges) {
				gl.uniform1f(uniform("u_width"), frame.edgeWidth);
				gl.uniform1f(uniform("u_dim"), frame.dim);
				gl.uniform1f(uniform("u_quietAlpha"), frame.quietAlpha);
			} else {
				color("u_warning", colors.warning ?? colors.node);
				color("u_error", colors.error ?? colors.node);
				color("u_selection", colors.dark ? "#f0a9eb" : "#942392");
				gl.uniform1f(uniform("u_halo"), colors.dark ? 0.22 : 0.16);
			}
			gl.drawArraysInstanced(primitive, 0, vertices, layer.count);
		}
	}

	private release() {
		const gl = this.gl;
		if (gl && this.layers) {
			for (const layer of new Set(Object.values(this.layers))) {
				gl.deleteProgram(layer.program);
				gl.deleteBuffer(layer.buffer);
				gl.deleteVertexArray(layer.vao);
			}
		}
		this.layers = undefined;
	}

	destroy() {
		this.canvas.removeEventListener("webglcontextlost", this.lost);
		this.canvas.removeEventListener("webglcontextrestored", this.restored);
		this.release();
	}
}
