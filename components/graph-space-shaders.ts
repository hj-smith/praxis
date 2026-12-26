import { SPACE_HEIGHT, TERRAIN_SIZE } from "../src/core/graph-space-kernel.ts";

const surface = `
	uniform sampler2D fieldPrevious;
	uniform sampler2D fieldCurrent;
	uniform vec2 fieldExtent;
	uniform float fieldMix;
	uniform float lift;
	uniform float ground;
	uniform float cursor;
	uniform float growthBeat;
	uniform float brainMix;
	const float heightScale = ${SPACE_HEIGHT.toFixed(1)};
	const float side = ${TERRAIN_SIZE.toFixed(1)};
	vec2 fieldUV(vec2 point) {
		return ((point / fieldExtent + 0.5) * (side - 1.0) + 0.5) / side;
	}
	vec4 filteredField(sampler2D field, vec2 uv) {
		#ifdef FIELD_LINEAR
			return texture2D(field, uv);
		#else
		vec2 cell = uv * side - 0.5;
		vec2 f = fract(cell);
		vec2 p = (floor(cell) + 0.5) / side;
		vec2 e = vec2(1.0 / side, 0.0);
		vec4 a = mix(texture2D(field, p), texture2D(field, p + e), f.x);
		vec4 b = mix(texture2D(field, p + e.yx), texture2D(field, p + e.xx), f.x);
		return mix(a, b, f.y);
		#endif
	}
	vec4 fieldAt(vec2 uv) {
		vec4 current = filteredField(fieldCurrent, uv);
		return fieldMix < 1.0 ? mix(filteredField(fieldPrevious, uv), current, fieldMix) : current;
	}
	vec3 place(vec3 p) {
		if (ground > 0.0) {
			float terrainHeight = fieldAt(fieldUV(p.xz)).r * heightScale;
			p.y = mix(p.y, terrainHeight * lift, ground);
		}
		p.y += 2.0;
		return p;
	}
`;

const ridgeInk = `
	uniform vec3 green;
	uniform vec3 fogInk;
	uniform vec3 ridge;
	uniform vec3 amber;
	uniform vec3 secondaryInk;
	float painted(vec4 field) { return max(max(field.g, field.b), field.a); }
	vec3 mountainInk(vec4 sampleValue) {
		vec3 color = mix(fogInk, ridge, smoothstep(0.035, 0.34, sampleValue.r));
		color = mix(color, green, smoothstep(0.04, 0.53, sampleValue.g));
		color = mix(color, secondaryInk, smoothstep(0.03, 0.46, sampleValue.a));
		return mix(color, amber, smoothstep(0.10, 0.70, sampleValue.b));
	}
`;

export const pointVertex = `${surface}
	attribute vec3 parentPoint;
	attribute vec3 brainPoint;
	attribute vec3 brainParent;
	attribute float charge;
	attribute vec3 inkColor;
	attribute vec3 lobeColor;
	attribute vec4 shapeData; // importance, kind, born, layer
	attribute vec4 stateData; // stage, rings, opacity, emphasis
	uniform float detail;
	uniform float pixelRatio;
	uniform vec2 viewport;
	varying vec3 tint;
	varying vec4 state;
	varying float aggregate;
	varying float size;
	varying float flag;
	varying float battery;
	varying float closeDamp;
	void main() {
		float birth = shapeData.z;
		float timeSince = cursor - birth;
		float reveal = step(0.0, timeSince);
		float stepProgress = growthBeat - shapeData.w * 0.047;
		float grow = growthBeat < 0.0 || abs(timeSince) > 0.00051 ? 1.0 : smoothstep(0.0, 0.19, stepProgress);
		vec3 point = mix(place(mix(parentPoint, position, grow)), mix(brainParent, brainPoint, grow), brainMix);
		gl_Position = projectionMatrix * modelViewMatrix * vec4(point, 1.0);
		tint = mix(inkColor, lobeColor, brainMix);
		state = stateData;
		state.z *= reveal * grow;
		aggregate = step(1.5, shapeData.y);
		float junction = step(0.5, shapeData.y) * (1.0 - aggregate);
		battery = charge;
		flag = step(1.5, state.x) * (1.0 - step(2.5, state.x)) * smoothstep(0.25, 0.8, ground * lift) * smoothstep(0.33, 0.65, detail);
		state.z *= mix(1.0, max(detail, state.w * 0.8), junction);
		float spread = min(1.0, log(1.0 + shapeData.x) / 3.0);
		float sizing = smoothstep(0.0, 0.85, detail);
		size = mix(4.6 + spread * 1.5, 7.8 + spread * 2.9, sizing);
		if (state.x < 1.5) size *= 0.78;
		if (state.x >= 2.5) size += 0.5;
		if (state.y > 0.0) size += mix(2.1, 3.0, sizing);
		size = min(14.0, size + state.w * 1.5);
		if (junction > 0.0) size = mix(2.0, 5.4, max(detail, state.w * 0.8));
		if (aggregate > 0.0) {
			size = clamp(14.0 + sqrt(shapeData.x) * 4.0, 18.0, 52.0);
			state.z *= 1.0 - smoothstep(0.03, 0.26, detail);
		}
		if (brainMix > 0.0) {
			float cellSize = mix(5.8 + spread * 2.3, 10.5 + spread * 2.6, sizing);
			cellSize += charge * mix(3.8, 7.2, sizing) + state.w * 1.6;
			if (mod(state.y, 2.0) > 0.5) cellSize += 2.6;
			size = mix(size, min(22.0, cellSize), brainMix * (1.0 - junction));
			state.z *= 1.0 - aggregate * brainMix;
		}
		float depth = max(length((modelViewMatrix * vec4(point, 1.0)).xyz), 1.0);
		closeDamp = 1.0 - smoothstep(16.0, 110.0, depth);
		if (aggregate > 0.5) {
			size = min(size, viewport.y * 0.10);
		} else {
			float maxNodeSize = brainMix > 0.5
				? min(24.0 + state.w * 2.0, viewport.y * 0.052)
				: min(19.0 + state.w * 3.0, viewport.y * 0.044);
			float spanned = (brainMix > 0.5 ? 1.15 : 0.85) * viewport.y / (depth * 0.849);
			size = min(max(size, min(spanned, maxNodeSize)), maxNodeSize);
		}
		gl_PointSize = state.z > 0.003 ? (size + flag * 7.0) * pixelRatio : 1.0;
	}
`;

export const pointFragment = `
	uniform vec3 selectInk;
	uniform vec3 amber;
	uniform vec3 rust;
	uniform vec3 gold;
	uniform vec3 cellLight;
	uniform float brainMix;
	varying vec3 tint;
	varying vec4 state;
	varying float aggregate;
	varying float size;
	varying float flag;
	varying float battery;
	varying float closeDamp;
	float ring(float d, float r, float w) {
		return 1.0 - smoothstep(w * 0.28, w, abs(d - r));
	}
	void main() {
		if (state.z <= 0.003) discard;
		vec2 p = (gl_PointCoord - 0.5) * 2.0;
		p = p * (size + flag * 7.0) / size;
		float d = length(p);
		vec3 color = tint;
		float aa = clamp(max(fwidth(d) * 0.72, 1.35 / max(size, 4.0)), 0.035, 0.24);
		float alpha = 1.0 - smoothstep(0.85 - aa, 0.85 + aa, d);
		if (state.x > 1.5 && state.x < 2.5) alpha *= smoothstep(0.43 - aa, 0.43 + aa, d);
		if (brainMix > 0.0) {
			float center = mix(0.30, 0.62, battery);
			float body = 1.0 - smoothstep(center - aa, center + aa, d);
			float haloDecay = mix(4.3, 7.4, closeDamp);
			float haloAlpha = mix(0.38, 0.14, closeDamp);
			float halo = exp(-haloDecay * d * d) * battery * haloAlpha * (1.0 - smoothstep(0.82, 0.98, d));
			bool due = mod(state.y, 2.0) > 0.5;
			float neuron = max(body * mix(0.30, 1.0, battery), halo);
			if (state.x < 2.5) neuron = max(body * battery * 0.64, ring(d, 0.59, 0.16 + aa * 0.20) * (state.x < 1.5 ? 0.36 : 0.70));
			if (state.y > 0.0 || state.w > 1.0) {
				float rim = ring(d, 0.80, 0.12 + aa * 0.29);
				color = mix(color, mod(state.y, 2.0) > 0.5 ? amber : state.w > 1.0 ? selectInk : gold, rim);
				neuron = max(neuron, rim * (due ? 0.65 : 1.0));
			}
			if (battery > 0.0) color = mix(color, cellLight, (1.0 - smoothstep(0.06, 0.36, d)) * battery * mix(0.68, 0.42, closeDamp));
			gl_FragColor = vec4(color, neuron * state.z * brainMix + alpha * state.z * (1.0 - brainMix));
			return;
		}
		if (aggregate > 0.0) alpha = exp(-d * d * 6.5) * 0.26 * (1.0 - closeDamp * 0.85);
		if (state.y > 0.0 || state.w >= 1.0) {
			bool due = mod(state.y, 2.0) > 0.5;
			bool steady = mod(floor(state.y / 2.0), 2.0) > 0.5;
			bool hard = mod(floor(state.y / 4.0), 2.0) > 0.5;
			float rim = ring(d, 0.79, 0.13 + aa * 0.36);
			vec3 rimInk = due ? amber : hard ? rust : steady ? gold : selectInk;
			float center = 1.0 - smoothstep(0.48 - aa * 0.5, 0.48 + aa * 0.5, d);
			color = mix(color, rimInk, rim / max(rim + center, 0.001));
			alpha = max(due ? center : alpha * 0.74, rim);
		}
		if (flag > 0.1) {
			float pole = (1.0 - smoothstep(0.04, 0.18, abs(p.x))) * step(-1.65, p.y) * step(p.y, -0.72);
			float pennant = step(0.0, p.x) * step(-1.65, p.y) * step(p.y, -0.90) * step(p.x, (-p.y - 0.88) * 0.95);
			float ink = max(pole, pennant) * flag;
			color = mix(color, selectInk, ink);
			alpha = max(alpha, ink);
		}
		gl_FragColor = vec4(color, alpha * state.z);
	}
`;

export const lineVertex = `${surface}${ridgeInk}
	attribute vec3 lineColor;
	attribute vec4 edgeData; // opacity, pattern, kind, class weight
	attribute vec3 otherEnd;
	attribute float endpoint;
	uniform float detail;
	uniform vec2 viewport;
	varying vec3 ink;
	varying vec3 styling;
	void main() {
		bool crest = edgeData.z > 2.5;
		vec3 p = position;
		vec3 q = otherEnd;
		if (crest) {
			vec4 field = vec4(0.0);
			if (ground > 0.0) field = fieldAt(fieldUV(p.xz));
			p.y = field.r * heightScale * lift;
			ink = mountainInk(field);
			float contrast = mix(0.43 + 0.21 * p.z / fieldExtent.y, 0.86, smoothstep(0.03, 0.55, painted(field)));
			styling = vec3(contrast * ground * smoothstep(0.008, 0.065, field.r), 0.0, 0.0);
			gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
			return;
		}
		p = place(p); q = place(q);
		vec4 a = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
		vec4 b = projectionMatrix * modelViewMatrix * vec4(q, 1.0);
		float pixels = length((a.xy / max(a.w, 0.01) - b.xy / max(b.w, 0.01)) * viewport * 0.5);
		float fine = smoothstep(0.16, 0.62, detail + edgeData.w);
		float blend = edgeData.z > 1.5 ? 1.0 - smoothstep(0.12, 0.50, detail) : mix(0.50, 1.0, fine);
		bool bridge = edgeData.z > 0.5 && edgeData.z < 1.5;
		if (bridge) blend = 1.0;
		ink = lineColor;
		styling = vec3(edgeData.x * blend * mix(1.0, 0.65, ground) * (1.0 - brainMix), edgeData.y, bridge ? endpoint * 0.69 : endpoint * min(pixels, 1800.0));
		gl_Position = a;
	}
`;

export const washVertex = `${surface}${ridgeInk}
	varying vec3 ink;
	varying float strength;
	varying float layer;
	void main() {
		vec4 field = fieldAt(fieldUV(position.xz));
		layer = position.y;
		vec3 point = vec3(position.x, field.r * heightScale * lift * mix(0.20, 1.0, layer), position.z);
		ink = mountainInk(field);
		float practiced = smoothstep(0.015, 0.65, painted(field));
		strength = mix(0.042, 0.35, practiced) * ground * lift * smoothstep(0.008, 0.068, field.r);
		gl_Position = projectionMatrix * modelViewMatrix * vec4(point, 1.0);
	}
`;

export const washFragment = `
	uniform float detail;
	varying vec3 ink;
	varying float strength;
	varying float layer;
	void main() {
		gl_FragColor = vec4(ink, strength * mix(1.0, 0.56, detail) * pow(clamp(layer, 0.0, 1.0), 1.25));
	}
`;

export const lineFragment = `
	varying vec3 ink;
	varying vec3 styling;
	void main() {
		if (styling.x < 0.003) discard;
		float marks = 1.0 - smoothstep(0.44, 0.58, fract(styling.z / 10.0));
		gl_FragColor = vec4(ink, styling.x * mix(1.0, marks, styling.y));
	}
`;

export const brainVertex = `
	attribute float part;
	attribute float grooveDepth;
	attribute vec2 cortexChart;
	varying vec2 chart;
	varying vec3 eyeNormal;
	varying vec3 eyePoint;
	varying float area;
	varying float groove;
	void main() {
		area = part;
		groove = grooveDepth;
		chart = cortexChart;
		eyeNormal = normalMatrix * normal;
		vec4 eye = modelViewMatrix * vec4(position, 1.0);
		eyePoint = eye.xyz;
		gl_Position = projectionMatrix * eye;
	}
`;

export const brainFragment = `
	uniform float brainMix;
	uniform sampler2D cortexPrevious;
	uniform sampler2D cortexCurrent;
	uniform float cortexMix;
	uniform vec3 fogInk;
	uniform vec3 ridge;
	uniform vec3 green;
	uniform float darkMode;
	uniform float detail;
	uniform vec2 cortexWindow;
	varying vec2 chart;
	varying vec3 eyeNormal;
	varying vec3 eyePoint;
	varying float area;
	varying float groove;
	void main() {
		vec3 normal = normalize(eyeNormal);
		float rim = pow(1.0 - clamp(dot(normal, normalize(-eyePoint)), 0.0, 1.0), 2.4);
		float light = clamp(dot(normal, normalize(vec3(-0.72, 0.56, 0.40))), 0.0, 1.0);
		float recess = smoothstep(0.22, 0.85, groove);
		float fold = smoothstep(0.025, 0.19, length(fwidth(normal))) * (1.0 - light * 0.57);
		float glass = cortexWindow.y > 0.0 ? mix(0.15, 1.0, smoothstep(cortexWindow.x, cortexWindow.x + cortexWindow.y, -eyePoint.z)) : 1.0;
		float passage = smoothstep(12.0, 28.0, length(eyePoint));
		if (passage < 0.001) discard;
		if (area > 1.5) {
			float outline = 0.040 + 0.26 * rim + 0.14 * fold + 0.077 * (1.0 - light);
			gl_FragColor = vec4(mix(fogInk, ridge, rim), outline * brainMix * glass * passage);
			return;
		}
		vec2 developed = mix(texture2D(cortexPrevious, chart).rg, texture2D(cortexCurrent, chart).rg, cortexMix);
		float charge = area < 0.0 ? developed.r : developed.g;
		float grown = smoothstep(0.07, 0.88, charge);
		float relief = mix(pow(1.0 - light, 1.7), pow(light, 1.35), darkMode);
		float alpha = 0.055 + 0.25 * relief + 0.25 * rim + 0.12 * fold + recess * mix(0.27, -0.13, darkMode);
		alpha += grown * (0.18 + 0.10 * light + 0.10 * fold);
		alpha *= mix(1.0, 0.69, detail);
		vec3 ink = mix(fogInk, ridge, clamp(fold * 0.45 + rim * 0.75 + recess * 0.64, 0.0, 1.0));
		ink = mix(ink, green, grown * mix(0.64, 0.85, darkMode));
		gl_FragColor = vec4(ink, max(0.0, alpha) * brainMix * glass * passage);
	}
`;

export const brainDepthFragment = `
	varying vec3 eyePoint;
	void main() {
		if (length(eyePoint) < 16.0) discard;
	}
`;

export const fiberVertex = `${surface}
	attribute vec3 brainPoint;
	attribute vec3 lineColor;
	attribute vec4 fiberData; // opacity, branch position, dashed, pulse hop plus direction
	uniform float detail;
	uniform float pulsePhase;
	varying vec3 fiberInk;
	varying vec4 fiber;
	void main() {
		vec3 p = mix(place(position), brainPoint, brainMix);
		gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
		fiberInk = lineColor;
		float direction = sign(fiberData.w);
		float hop = abs(fiberData.w) - 1.0;
		float along = direction < 0.0 ? 1.0 - fiberData.y : fiberData.y;
		float pulse = (hop + along) * 0.103;
		fiber = vec4(fiberData.x * brainMix, fiberData.y, fiberData.z,
			fiberData.w == 0.0 ? -2.0 : (pulsePhase - pulse));
	}
`;

export const fiberFragment = `
	uniform vec3 impulseInk;
	varying vec3 fiberInk;
	varying vec4 fiber;
	void main() {
		if (fiber.x < 0.004) discard;
		float mark = 1.0 - smoothstep(0.51, 0.73, fract(fiber.y * 15.0));
		float glow = smoothstep(-0.006, 0.014, fiber.w) * (1.0 - smoothstep(0.035, 0.112, fiber.w));
		float alpha = max(fiber.x * mix(1.0, mark, fiber.z), glow * 0.92);
		gl_FragColor = vec4(mix(fiberInk, impulseInk, glow), alpha);
	}
`;
