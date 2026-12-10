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
	vec3 mountainInk(vec4 sampleValue) {
		vec3 color = mix(ridge, fogInk, 0.60 + 0.35 * sampleValue.a);
		color = mix(color, green, smoothstep(0.03, 0.48, sampleValue.g));
		return mix(color, amber, smoothstep(0.04, 0.39, sampleValue.b));
	}
`;

export const pointVertex = `${surface}
	attribute vec3 parentPoint;
	attribute vec3 inkColor;
	attribute vec4 shapeData; // importance, kind, born, layer
	attribute vec4 stateData; // stage, rings, opacity, emphasis
	uniform float detail;
	uniform float pixelRatio;
	varying vec3 tint;
	varying vec4 state;
	varying float aggregate;
	varying float size;
	varying float flag;
	void main() {
		float birth = shapeData.z;
		float timeSince = cursor - birth;
		float reveal = step(0.0, timeSince);
		float stepProgress = growthBeat - shapeData.w * 0.047;
		float grow = growthBeat < 0.0 || abs(timeSince) > 0.00051 ? 1.0 : smoothstep(0.0, 0.19, stepProgress);
		vec3 point = place(mix(parentPoint, position, grow));
		gl_Position = projectionMatrix * modelViewMatrix * vec4(point, 1.0);
		tint = inkColor;
		state = stateData;
		state.z *= reveal * grow;
		aggregate = step(1.5, shapeData.y);
		float junction = step(0.5, shapeData.y) * (1.0 - aggregate);
		flag = step(1.5, state.x) * (1.0 - step(2.5, state.x)) * smoothstep(0.25, 0.8, ground * lift) * smoothstep(0.33, 0.65, detail);
		state.z *= mix(0.69 + detail * 0.31, max(detail, state.w * 0.5), junction);
		size = clamp(mix(2.15 + min(shapeData.x, 6.0) * 0.15, 5.2 + log(1.0 + shapeData.x) * 1.65, detail)
			+ state.w * 3.0, 1.5, 14.0);
		if (junction > 0.0) size = mix(1.5, 5.0, max(detail, state.w * 0.5));
		if (aggregate > 0.0) {
			size = clamp(14.0 + sqrt(shapeData.x) * 4.0, 18.0, 62.0);
			state.z *= 1.0 - smoothstep(0.05, 0.37, detail);
		}
		gl_PointSize = state.z > 0.003 ? (size + (flag > 0.1 ? 8.0 : 0.0)) * pixelRatio : 1.0;
	}
`;

export const pointFragment = `
	uniform vec3 selectInk;
	uniform vec3 amber;
	uniform vec3 rust;
	uniform vec3 gold;
	varying vec3 tint;
	varying vec4 state;
	varying float aggregate;
	varying float size;
	varying float flag;
	float ring(float d, float r, float w) {
		return 1.0 - smoothstep(w * 0.28, w, abs(d - r));
	}
	void main() {
		if (state.z <= 0.003) discard;
		vec2 p = (gl_PointCoord - 0.5) * 2.0;
		if (flag > 0.1) p = p * (size + 8.0) / size - vec2(0.0, 0.45);
		float d = length(p);
		vec3 color = mix(tint, selectInk, step(1.5, state.w) * 0.88);
		float core = 1.0 - smoothstep(0.30, 0.74, d);
		float halo = exp(-d * d * 5.0) * (1.0 - smoothstep(0.70, 1.0, d));
		float alpha = core * 0.86 + halo * 0.14;
		if (state.x < 1.5) alpha = 1.0 - smoothstep(0.35, 0.87, d);
		else if (state.x < 2.5) alpha = ring(d, 0.60, 0.29) * 0.82;
		else if (state.x < 3.5) alpha = core * 0.50 + ring(d, 0.57, 0.18) * 0.43;
		if (aggregate > 0.0) alpha = halo * 0.35;
		if (state.y > 0.0 || state.w >= 1.0) {
			bool due = mod(state.y, 2.0) > 0.5;
			bool steady = mod(floor(state.y / 2.0), 2.0) > 0.5;
			bool hard = mod(floor(state.y / 4.0), 2.0) > 0.5;
			float rim = ring(d, 0.79, 0.19);
			vec3 rimInk = hard ? rust : due ? amber : steady ? gold : selectInk;
			if (hard && due && p.y < 0.0) rimInk = amber;
			color = mix(color, rimInk, rim);
			alpha = max(alpha * (1.0 - rim * 0.50), rim * 0.91);
		}
		if (flag > 0.1) {
			float pole = (1.0 - smoothstep(0.08, 0.19, abs(p.x))) * step(-2.0, p.y) * step(p.y, 0.0);
			float pennant = step(0.0, p.x) * step(-1.95, p.y) * step(p.y, -1.08) * step(p.x, (p.y + 1.95) * 1.5);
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
			float contrast = mix(0.37, 0.76, smoothstep(0.04, 0.46, max(field.g, field.b)));
			styling = vec3(contrast * ground * smoothstep(0.012, 0.058, field.r), 0.0, 0.0);
			gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
			return;
		}
		p = place(p); q = place(q);
		vec4 a = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
		vec4 b = projectionMatrix * modelViewMatrix * vec4(q, 1.0);
		float pixels = length((a.xy / max(a.w, 0.01) - b.xy / max(b.w, 0.01)) * viewport * 0.5);
		float fine = smoothstep(0.16, 0.62, detail + edgeData.w);
		float blend = edgeData.z > 1.5 ? 1.0 - smoothstep(0.12, 0.50, detail) : mix(0.22, 1.0, fine);
		bool bridge = edgeData.z > 0.5 && edgeData.z < 1.5;
		if (bridge) blend = 1.0;
		ink = lineColor;
		styling = vec3(edgeData.x * blend * mix(1.0, 0.46, ground), edgeData.y, bridge ? endpoint * 0.69 : endpoint * min(pixels, 1800.0));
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
		float practiced = smoothstep(0.03, 0.66, max(field.g, field.b));
		strength = mix(0.058, 0.20, practiced) * ground * lift * smoothstep(0.017, 0.10, field.r);
		gl_Position = projectionMatrix * modelViewMatrix * vec4(point, 1.0);
	}
`;

export const washFragment = `
	varying vec3 ink;
	varying float strength;
	varying float layer;
	void main() {
		gl_FragColor = vec4(ink, strength * pow(clamp(layer, 0.0, 1.0), 2.2));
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
