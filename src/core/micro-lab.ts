import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export type MicroLabLocale = "en" | "zh-CN";

export const microLabAxesSchema = Type.Object({
	xLabel: Type.String({ minLength: 1 }),
	xUnit: Type.Optional(Type.String()),
	xMin: Type.Number(),
	xMax: Type.Number(),
	yLabel: Type.String({ minLength: 1 }),
	yUnit: Type.Optional(Type.String()),
	yMin: Type.Number(),
	yMax: Type.Number(),
});

export const microLabParameterSchema = Type.Object({
	id: Type.String({ minLength: 1, pattern: "^[A-Za-z_][A-Za-z0-9_]*$" }),
	label: Type.String({ minLength: 1 }),
	unit: Type.Optional(Type.String()),
	min: Type.Number(),
	max: Type.Number(),
	step: Type.Number({ exclusiveMinimum: 0 }),
	defaultValue: Type.Number(),
});

export const microLabSecondarySeriesSchema = Type.Object({
	label: Type.String({ minLength: 1 }),
	expression: Type.String({ minLength: 1 }),
});

export const microLabModelSchema = Type.Object({
	expression: Type.String({ minLength: 1 }),
	label: Type.Optional(Type.String()),
	secondarySeries: Type.Optional(microLabSecondarySeriesSchema),
});

export const microLabLocaleOverlaySchema = Type.Object({
	title: Type.String({ minLength: 1 }),
	phenomenon: Type.String({ minLength: 1 }),
	predictionPrompt: Type.String({ minLength: 1 }),
	explanation: Type.String({ minLength: 1 }),
	axes: Type.Optional(
		Type.Object({
			xLabel: Type.String({ minLength: 1 }),
			yLabel: Type.String({ minLength: 1 }),
		}),
	),
	parameterLabels: Type.Optional(Type.Record(Type.String(), Type.String())),
	primaryLabel: Type.Optional(Type.String()),
	secondaryLabel: Type.Optional(Type.String()),
});

export const microLabSpecSchema = Type.Object({
	id: Type.String({ minLength: 1 }),
	title: Type.String({ minLength: 1 }),
	phenomenon: Type.String({ minLength: 1 }),
	predictionPrompt: Type.String({ minLength: 1 }),
	explanation: Type.String({ minLength: 1 }),
	anchorNodeIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
	axes: microLabAxesSchema,
	parameters: Type.Array(microLabParameterSchema, { minItems: 1, maxItems: 8 }),
	model: microLabModelSchema,
	secondarySeries: Type.Optional(microLabSecondarySeriesSchema),
	translations: Type.Optional(
		Type.Object({
			en: Type.Optional(microLabLocaleOverlaySchema),
			"zh-CN": Type.Optional(microLabLocaleOverlaySchema),
		}),
	),
});

export type MicroLabAxes = Static<typeof microLabAxesSchema>;
export type MicroLabParameter = Static<typeof microLabParameterSchema>;
export type MicroLabSecondarySeries = Static<typeof microLabSecondarySeriesSchema>;
export type MicroLabModel = Static<typeof microLabModelSchema>;
export type MicroLabLocaleOverlay = Static<typeof microLabLocaleOverlaySchema>;
export type MicroLabSpec = Static<typeof microLabSpecSchema>;

export interface MicroLabPoint {
	x: number;
	y: number;
}

export type MicroLabVerdict = "aligned" | "partial" | "inverted_intuition";

export interface MicroLabGapRegion {
	xStart: number;
	xEnd: number;
	xCenter: number;
	maxAbsDeltaY: number;
}

export interface MicroLabComparison {
	shapeCorrelation: number;
	normalizedRmse: number;
	peakOrInflectionDeltaX: number;
	featureKind: "peak" | "inflection";
	predictedFeatureX: number;
	simulatedFeatureX: number;
	markedInflectionDeltaX: number | null;
	maxGapRegion: MicroLabGapRegion;
	verdict: MicroLabVerdict;
	diagnostic: string;
	diagnostics: Record<MicroLabLocale, string>;
}

export interface MicroLabCompletionPayload {
	specId: string;
	confidence: 25 | 50 | 75 | 95;
	drawnPoints: MicroLabPoint[];
	markedInflectionX: number | null;
	parameterValues: Record<string, number>;
	comparison: MicroLabComparison;
}

// ─── Zero-eval Recursive-Descent Mathematical Expression Engine ──────────────

export class MathExpressionError extends Error {
	readonly position: number;
	constructor(message: string, position = 0) {
		super(message);
		this.name = "MathExpressionError";
		this.position = position;
	}
}

type Token =
	| { kind: "number"; value: number; pos: number }
	| { kind: "ident"; name: string; pos: number }
	| { kind: "op"; op: string; pos: number }
	| { kind: "lparen"; pos: number }
	| { kind: "rparen"; pos: number }
	| { kind: "comma"; pos: number }
	| { kind: "question"; pos: number }
	| { kind: "colon"; pos: number }
	| { kind: "eof"; pos: number };

export type MathAstNode =
	| { type: "number"; value: number }
	| { type: "ident"; name: string }
	| { type: "unary"; op: "+" | "-" | "!"; argument: MathAstNode }
	| {
			type: "binary";
			op: "+" | "-" | "*" | "/" | "%" | "^" | "<" | "<=" | ">" | ">=" | "==" | "!=" | "&&" | "||";
			left: MathAstNode;
			right: MathAstNode;
	  }
	| { type: "ternary"; condition: MathAstNode; consequent: MathAstNode; alternate: MathAstNode }
	| { type: "call"; callee: string; args: MathAstNode[] };

const BUILTIN_CONSTANTS: Readonly<Record<string, number>> = {
	pi: Math.PI,
	PI: Math.PI,
	e: Math.E,
	E: Math.E,
	true: 1,
	false: 0,
};

interface MathFuncSpec {
	minArgs: number;
	maxArgs: number;
	eval: (args: readonly number[]) => number;
}

function stableLogistic(u: number): number {
	if (!Number.isFinite(u)) return u > 0 ? 1 : u < 0 ? 0 : Number.NaN;
	if (u >= 0) {
		const z = Math.exp(-u);
		return 1 / (1 + z);
	}
	const z = Math.exp(u);
	return z / (1 + z);
}

const BUILTIN_FUNCTIONS: Readonly<Record<string, MathFuncSpec>> = {
	min: { minArgs: 1, maxArgs: 8, eval: (a) => Math.min(...a) },
	max: { minArgs: 1, maxArgs: 8, eval: (a) => Math.max(...a) },
	abs: { minArgs: 1, maxArgs: 1, eval: ([a]) => Math.abs(a!) },
	exp: { minArgs: 1, maxArgs: 1, eval: ([a]) => Math.exp(a!) },
	ln: { minArgs: 1, maxArgs: 1, eval: ([a]) => Math.log(a!) },
	log10: { minArgs: 1, maxArgs: 1, eval: ([a]) => Math.log10(a!) },
	log: {
		minArgs: 1,
		maxArgs: 2,
		eval: (a) => (a.length === 2 ? Math.log(a[0]!) / Math.log(a[1]!) : Math.log(a[0]!)),
	},
	sqrt: { minArgs: 1, maxArgs: 1, eval: ([a]) => Math.sqrt(a!) },
	sin: { minArgs: 1, maxArgs: 1, eval: ([a]) => Math.sin(a!) },
	cos: { minArgs: 1, maxArgs: 1, eval: ([a]) => Math.cos(a!) },
	tan: { minArgs: 1, maxArgs: 1, eval: ([a]) => Math.tan(a!) },
	asin: { minArgs: 1, maxArgs: 1, eval: ([a]) => Math.asin(a!) },
	acos: { minArgs: 1, maxArgs: 1, eval: ([a]) => Math.acos(a!) },
	atan: { minArgs: 1, maxArgs: 1, eval: ([a]) => Math.atan(a!) },
	atan2: { minArgs: 2, maxArgs: 2, eval: ([y, x]) => Math.atan2(y!, x!) },
	sinh: { minArgs: 1, maxArgs: 1, eval: ([a]) => Math.sinh(a!) },
	cosh: { minArgs: 1, maxArgs: 1, eval: ([a]) => Math.cosh(a!) },
	tanh: { minArgs: 1, maxArgs: 1, eval: ([a]) => Math.tanh(a!) },
	pow: { minArgs: 2, maxArgs: 2, eval: ([a, b]) => Math.pow(a!, b!) },
	clamp: {
		minArgs: 3,
		maxArgs: 3,
		eval: ([v, lo, hi]) => {
			const lower = Math.min(lo!, hi!);
			const upper = Math.max(lo!, hi!);
			return Math.min(Math.max(v!, lower), upper);
		},
	},
	step: {
		minArgs: 1,
		maxArgs: 1,
		eval: ([a]) => (Number.isNaN(a!) ? Number.NaN : a! >= 0 ? 1 : 0),
	},
	smoothstep: {
		minArgs: 3,
		maxArgs: 3,
		eval: ([edge0, edge1, val]) => {
			const span = edge1! - edge0!;
			if (Math.abs(span) < 1e-12) return val! >= edge0! ? 1 : 0;
			const t = Math.min(Math.max((val! - edge0!) / span, 0), 1);
			return t * t * (3 - 2 * t);
		},
	},
	logistic: {
		minArgs: 1,
		maxArgs: 3,
		eval: (a) => {
			if (a.length === 1) return stableLogistic(a[0]!);
			if (a.length === 2) return stableLogistic(a[1]! * a[0]!);
			return stableLogistic(a[1]! * (a[0]! - a[2]!));
		},
	},
	sign: { minArgs: 1, maxArgs: 1, eval: ([a]) => Math.sign(a!) },
	floor: { minArgs: 1, maxArgs: 1, eval: ([a]) => Math.floor(a!) },
	ceil: { minArgs: 1, maxArgs: 1, eval: ([a]) => Math.ceil(a!) },
	round: { minArgs: 1, maxArgs: 1, eval: ([a]) => Math.round(a!) },
};

function tokenizeMathExpression(source: string): Token[] {
	const tokens: Token[] = [];
	const len = source.length;
	let i = 0;

	while (i < len) {
		const ch = source[i]!;
		if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
			i++;
			continue;
		}
		if (ch === "(") {
			tokens.push({ kind: "lparen", pos: i++ });
			continue;
		}
		if (ch === ")") {
			tokens.push({ kind: "rparen", pos: i++ });
			continue;
		}
		if (ch === ",") {
			tokens.push({ kind: "comma", pos: i++ });
			continue;
		}
		if (ch === "?") {
			tokens.push({ kind: "question", pos: i++ });
			continue;
		}
		if (ch === ":") {
			tokens.push({ kind: "colon", pos: i++ });
			continue;
		}

		// Two-character operators
		const two = source.slice(i, i + 2);
		if (two === "<=" || two === ">=" || two === "==" || two === "!=" || two === "&&" || two === "||") {
			tokens.push({ kind: "op", op: two, pos: i });
			i += 2;
			continue;
		}
		if (two === "**") {
			tokens.push({ kind: "op", op: "^", pos: i });
			i += 2;
			continue;
		}

		// Single-character operators
		if ("+-*/%^<>!".includes(ch)) {
			tokens.push({ kind: "op", op: ch, pos: i++ });
			continue;
		}

		// Numeric literal: 123, 12.34, .5, 1e-4
		if ((ch >= "0" && ch <= "9") || (ch === "." && i + 1 < len && source[i + 1]! >= "0" && source[i + 1]! <= "9")) {
			const start = i;
			let sawDot = false;
			while (i < len) {
				const c = source[i]!;
				if (c >= "0" && c <= "9") {
					i++;
				} else if (c === "." && !sawDot) {
					sawDot = true;
					i++;
				} else {
					break;
				}
			}
			if (i < len && (source[i] === "e" || source[i] === "E")) {
				const expStart = i;
				i++;
				if (i < len && (source[i] === "+" || source[i] === "-")) i++;
				const digitStart = i;
				while (i < len && source[i]! >= "0" && source[i]! <= "9") i++;
				if (i === digitStart) {
					throw new MathExpressionError(
						`Invalid scientific notation near "${source.slice(start, i)}"`,
						expStart,
					);
				}
			}
			const raw = source.slice(start, i);
			const value = Number(raw);
			if (!Number.isFinite(value)) {
				throw new MathExpressionError(`Numeric literal out of finite range: "${raw}"`, start);
			}
			tokens.push({ kind: "number", value, pos: start });
			continue;
		}

		// Identifier
		if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_") {
			const start = i;
			i++;
			while (i < len) {
				const c = source[i]!;
				if ((c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c === "_") {
					i++;
				} else {
					break;
				}
			}
			tokens.push({ kind: "ident", name: source.slice(start, i), pos: start });
			continue;
		}

		throw new MathExpressionError(`Unexpected character "${ch}" at position ${i}`, i);
	}

	tokens.push({ kind: "eof", pos: len });
	return tokens;
}

export function parseMathExpression(expression: string): MathAstNode {
	if (typeof expression !== "string" || expression.trim().length === 0) {
		throw new MathExpressionError("Expression must be a non-empty string", 0);
	}
	const tokens = tokenizeMathExpression(expression);
	let cursor = 0;

	const peek = (): Token => tokens[cursor]!;
	const consume = (): Token => tokens[cursor++]!;

	function parseTernary(): MathAstNode {
		const condition = parseLogicalOr();
		if (peek().kind === "question") {
			consume();
			const consequent = parseTernary();
			const colon = peek();
			if (colon.kind !== "colon") {
				throw new MathExpressionError(`Expected ":" in ternary expression at position ${colon.pos}`, colon.pos);
			}
			consume();
			const alternate = parseTernary();
			return { type: "ternary", condition, consequent, alternate };
		}
		return condition;
	}

	function parseLogicalOr(): MathAstNode {
		let left = parseLogicalAnd();
		while (peek().kind === "op" && (peek() as { op: string }).op === "||") {
			consume();
			const right = parseLogicalAnd();
			left = { type: "binary", op: "||", left, right };
		}
		return left;
	}

	function parseLogicalAnd(): MathAstNode {
		let left = parseComparison();
		while (peek().kind === "op" && (peek() as { op: string }).op === "&&") {
			consume();
			const right = parseComparison();
			left = { type: "binary", op: "&&", left, right };
		}
		return left;
	}

	function parseComparison(): MathAstNode {
		let left = parseAdditive();
		while (peek().kind === "op") {
			const op = (peek() as { op: string }).op;
			if (op === "<" || op === "<=" || op === ">" || op === ">=" || op === "==" || op === "!=") {
				consume();
				const right = parseAdditive();
				left = { type: "binary", op, left, right };
			} else {
				break;
			}
		}
		return left;
	}

	function parseAdditive(): MathAstNode {
		let left = parseMultiplicative();
		while (peek().kind === "op") {
			const op = (peek() as { op: string }).op;
			if (op === "+" || op === "-") {
				consume();
				const right = parseMultiplicative();
				left = { type: "binary", op, left, right };
			} else {
				break;
			}
		}
		return left;
	}

	function parseMultiplicative(): MathAstNode {
		let left = parseUnary();
		while (peek().kind === "op") {
			const op = (peek() as { op: string }).op;
			if (op === "*" || op === "/" || op === "%") {
				consume();
				const right = parseUnary();
				left = { type: "binary", op, left, right };
			} else {
				break;
			}
		}
		return left;
	}

	function parseUnary(): MathAstNode {
		const tok = peek();
		if (tok.kind === "op" && (tok.op === "+" || tok.op === "-" || tok.op === "!")) {
			consume();
			const argument = parseUnary();
			return { type: "unary", op: tok.op, argument };
		}
		return parsePower();
	}

	function parsePower(): MathAstNode {
		const base = parsePrimary();
		const tok = peek();
		if (tok.kind === "op" && tok.op === "^") {
			consume();
			const exponent = parseUnary();
			return { type: "binary", op: "^", left: base, right: exponent };
		}
		return base;
	}

	function parsePrimary(): MathAstNode {
		const tok = peek();
		if (tok.kind === "number") {
			consume();
			return { type: "number", value: tok.value };
		}
		if (tok.kind === "ident") {
			consume();
			if (peek().kind === "lparen") {
				consume();
				const fnSpec = BUILTIN_FUNCTIONS[tok.name];
				if (!fnSpec) {
					throw new MathExpressionError(
						`Unknown math function "${tok.name}". Supported: ${Object.keys(BUILTIN_FUNCTIONS).join(", ")}`,
						tok.pos,
					);
				}
				const args: MathAstNode[] = [];
				if (peek().kind !== "rparen") {
					args.push(parseTernary());
					while (peek().kind === "comma") {
						consume();
						args.push(parseTernary());
					}
				}
				const close = peek();
				if (close.kind !== "rparen") {
					throw new MathExpressionError(
						`Expected ")" closing call to "${tok.name}" at position ${close.pos}`,
						close.pos,
					);
				}
				consume();
				if (args.length < fnSpec.minArgs || args.length > fnSpec.maxArgs) {
					const expected =
						fnSpec.minArgs === fnSpec.maxArgs
							? `${fnSpec.minArgs}`
							: `${fnSpec.minArgs}..${fnSpec.maxArgs}`;
					throw new MathExpressionError(
						`Function "${tok.name}" expects ${expected} argument(s), got ${args.length}`,
						tok.pos,
					);
				}
				return { type: "call", callee: tok.name, args };
			}
			return { type: "ident", name: tok.name };
		}
		if (tok.kind === "lparen") {
			consume();
			const inner = parseTernary();
			const close = peek();
			if (close.kind !== "rparen") {
				throw new MathExpressionError(`Expected ")" at position ${close.pos}`, close.pos);
			}
			consume();
			return inner;
		}
		throw new MathExpressionError(
			tok.kind === "eof"
				? `Unexpected end of expression at position ${tok.pos}`
				: `Unexpected token at position ${tok.pos}`,
			tok.pos,
		);
	}

	const ast = parseTernary();
	const trailing = peek();
	if (trailing.kind !== "eof") {
		throw new MathExpressionError(`Unexpected trailing token at position ${trailing.pos}`, trailing.pos);
	}
	return ast;
}

export function extractExpressionIdentifiers(astOrExpr: MathAstNode | string): Set<string> {
	const ast = typeof astOrExpr === "string" ? parseMathExpression(astOrExpr) : astOrExpr;
	const out = new Set<string>();
	function visit(node: MathAstNode): void {
		switch (node.type) {
			case "number":
				return;
			case "ident":
				if (!(node.name in BUILTIN_CONSTANTS)) out.add(node.name);
				return;
			case "unary":
				visit(node.argument);
				return;
			case "binary":
				visit(node.left);
				visit(node.right);
				return;
			case "ternary":
				visit(node.condition);
				visit(node.consequent);
				visit(node.alternate);
				return;
			case "call":
				for (const arg of node.args) visit(arg);
				return;
		}
	}
	visit(ast);
	return out;
}

export function evaluateAst(node: MathAstNode, vars: Readonly<Record<string, number>>): number {
	switch (node.type) {
		case "number":
			return node.value;
		case "ident": {
			if (Object.prototype.hasOwnProperty.call(vars, node.name)) {
				return vars[node.name]!;
			}
			if (Object.prototype.hasOwnProperty.call(BUILTIN_CONSTANTS, node.name)) {
				return BUILTIN_CONSTANTS[node.name]!;
			}
			return Number.NaN;
		}
		case "unary": {
			const v = evaluateAst(node.argument, vars);
			if (node.op === "+") return +v;
			if (node.op === "-") return -v;
			return v === 0 ? 1 : 0;
		}
		case "ternary": {
			const cond = evaluateAst(node.condition, vars);
			if (Number.isNaN(cond)) return Number.NaN;
			return cond !== 0 ? evaluateAst(node.consequent, vars) : evaluateAst(node.alternate, vars);
		}
		case "binary": {
			if (node.op === "&&") {
				const l = evaluateAst(node.left, vars);
				if (Number.isNaN(l)) return Number.NaN;
				if (l === 0) return 0;
				const r = evaluateAst(node.right, vars);
				return Number.isNaN(r) ? Number.NaN : r !== 0 ? 1 : 0;
			}
			if (node.op === "||") {
				const l = evaluateAst(node.left, vars);
				if (Number.isNaN(l)) return Number.NaN;
				if (l !== 0) return 1;
				const r = evaluateAst(node.right, vars);
				return Number.isNaN(r) ? Number.NaN : r !== 0 ? 1 : 0;
			}
			const l = evaluateAst(node.left, vars);
			const r = evaluateAst(node.right, vars);
			if (Number.isNaN(l) || Number.isNaN(r)) return Number.NaN;
			switch (node.op) {
				case "+":
					return l + r;
				case "-":
					return l - r;
				case "*":
					return l * r;
				case "/":
					return l / r;
				case "%":
					return l % r;
				case "^":
					return Math.pow(l, r);
				case "<":
					return l < r ? 1 : 0;
				case "<=":
					return l <= r ? 1 : 0;
				case ">":
					return l > r ? 1 : 0;
				case ">=":
					return l >= r ? 1 : 0;
				case "==":
					return Math.abs(l - r) <= 1e-12 ? 1 : 0;
				case "!=":
					return Math.abs(l - r) > 1e-12 ? 1 : 0;
			}
			return Number.NaN;
		}
		case "call": {
			const fn = BUILTIN_FUNCTIONS[node.callee];
			if (!fn) return Number.NaN;
			const evaluated = node.args.map((arg) => evaluateAst(arg, vars));
			if (evaluated.some((v) => Number.isNaN(v))) return Number.NaN;
			return fn.eval(evaluated);
		}
	}
}

export function compileMathExpression(expression: string): (vars: Readonly<Record<string, number>>) => number {
	const ast = parseMathExpression(expression);
	return (vars) => evaluateAst(ast, vars);
}

export function evaluateMathExpression(expression: string, vars: Readonly<Record<string, number>>): number {
	const ast = parseMathExpression(expression);
	return evaluateAst(ast, vars);
}

// ─── Series Evaluation & Spec Validation ─────────────────────────────────────

export function defaultParameterValues(spec: Pick<MicroLabSpec, "parameters">): Record<string, number> {
	const out: Record<string, number> = {};
	for (const param of spec.parameters) {
		out[param.id] = param.defaultValue;
	}
	return out;
}

export function resolveSecondarySeries(spec: MicroLabSpec): MicroLabSecondarySeries | undefined {
	return spec.secondarySeries ?? spec.model.secondarySeries;
}

function sanitizeSampledSeries(
	raw: ReadonlyArray<{ x: number; y: number }>,
	yMin: number,
	yMax: number,
): MicroLabPoint[] {
	const lo = Math.min(yMin, yMax);
	const hi = Math.max(yMin, yMax);
	const span = Math.max(1e-9, hi - lo);
	const softFloor = lo - span * 2;
	const softCeil = hi + span * 2;
	const fallbackMid = Math.min(Math.max(0, lo), hi);

	// Pass 1: clamp +/-Infinity to [lo, hi] and soft-clamp extreme numerical blow-ups.
	const pass1 = raw.map((pt) => {
		if (pt.y === Number.POSITIVE_INFINITY) return { x: pt.x, y: hi };
		if (pt.y === Number.NEGATIVE_INFINITY) return { x: pt.x, y: lo };
		if (Number.isFinite(pt.y)) {
			return { x: pt.x, y: Math.min(Math.max(pt.y, softFloor), softCeil) };
		}
		return { x: pt.x, y: Number.NaN };
	});

	// Pass 2: fill any NaN slots from nearest finite neighbors (e.g., removable 0/0 at one sample).
	let lastFinite: number | undefined;
	for (let i = 0; i < pass1.length; i++) {
		if (Number.isFinite(pass1[i]!.y)) {
			lastFinite = pass1[i]!.y;
		} else if (lastFinite !== undefined) {
			pass1[i] = { x: pass1[i]!.x, y: lastFinite };
		}
	}
	let nextFinite: number | undefined;
	for (let i = pass1.length - 1; i >= 0; i--) {
		if (Number.isFinite(pass1[i]!.y)) {
			nextFinite = pass1[i]!.y;
		} else {
			pass1[i] = { x: pass1[i]!.x, y: nextFinite ?? fallbackMid };
		}
	}
	return pass1;
}

function evaluateExpressionGrid(
	expression: string,
	axes: MicroLabAxes,
	paramValues: Readonly<Record<string, number>>,
	samples: number,
	field: string,
): MicroLabPoint[] {
	const count = Math.max(2, Math.min(1000, Math.floor(samples)));
	try {
		const fn = compileMathExpression(expression);
		const vars: Record<string, number> = { ...paramValues, x: axes.xMin };
		const raw: MicroLabPoint[] = [];
		for (let i = 0; i < count; i++) {
			const x = axes.xMin + ((axes.xMax - axes.xMin) * i) / (count - 1);
			vars.x = x;
			raw.push({ x, y: fn(vars) });
		}
		if (!raw.some(point => Number.isFinite(point.y))) {
			throw new Error(`No finite sample values (${count} NaN/Infinity results)`);
		}
		return sanitizeSampledSeries(raw, axes.yMin, axes.yMax);
	} catch (error) {
		throw new Error(`${field}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
	}
}

export function evaluateMicroLabSeries(
	spec: MicroLabSpec,
	paramValues: Record<string, number>,
	samples = 120,
): Array<{ x: number; y: number }> {
	const merged = { ...defaultParameterValues(spec), ...paramValues };
	return evaluateExpressionGrid(spec.model.expression, spec.axes, merged, samples, "model.expression");
}

export function evaluateMicroLabSecondarySeries(
	spec: MicroLabSpec,
	paramValues: Record<string, number>,
	samples = 120,
): Array<{ x: number; y: number }> | null {
	const secondary = resolveSecondarySeries(spec);
	if (!secondary) return null;
	const merged = { ...defaultParameterValues(spec), ...paramValues };
	const field = spec.secondarySeries ? "secondarySeries.expression" : "model.secondarySeries.expression";
	return evaluateExpressionGrid(secondary.expression, spec.axes, merged, samples, field);
}

export interface MicroLabValidationResult {
	ok: boolean;
	problems: string[];
}

export function validateMicroLabSpec(candidate: unknown): MicroLabValidationResult {
	const problems: string[] = [];
	if (!Value.Check(microLabSpecSchema, candidate)) {
		for (const err of Value.Errors(microLabSpecSchema, candidate)) {
			const errPath = (err as { instancePath?: string; path?: string }).instancePath ?? (err as { path?: string }).path ?? "/";
			problems.push(`${errPath || "/"}: ${err.message}`);
		}
		return { ok: false, problems };
	}

	const spec = candidate;
	if (!Number.isFinite(spec.axes.xMin) || !Number.isFinite(spec.axes.xMax) || spec.axes.xMax <= spec.axes.xMin) {
		problems.push("axes.xMax must be strictly greater than axes.xMin");
	}
	if (!Number.isFinite(spec.axes.yMin) || !Number.isFinite(spec.axes.yMax) || spec.axes.yMax <= spec.axes.yMin) {
		problems.push("axes.yMax must be strictly greater than axes.yMin");
	}

	const paramIds = new Set<string>();
	for (const p of spec.parameters) {
		if (p.id === "x" || p.id in BUILTIN_CONSTANTS || p.id in BUILTIN_FUNCTIONS) {
			problems.push(`Parameter id "${p.id}" collides with reserved variable/function name`);
		}
		if (paramIds.has(p.id)) {
			problems.push(`Duplicate parameter id "${p.id}"`);
		}
		paramIds.add(p.id);
		if (p.max <= p.min) {
			problems.push(`Parameter "${p.id}" must have max > min (got ${p.min}..${p.max})`);
		}
		if (p.defaultValue < p.min || p.defaultValue > p.max) {
			problems.push(`Parameter "${p.id}" defaultValue (${p.defaultValue}) must lie within [${p.min}, ${p.max}]`);
		}
	}

	const checkExpr = (label: string, expr: string) => {
		let ast: MathAstNode;
		try {
			ast = parseMathExpression(expr);
		} catch (err) {
			problems.push(`${label} failed to parse: ${err instanceof Error ? err.message : String(err)}`);
			return;
		}
		const idents = extractExpressionIdentifiers(ast);
		for (const ident of idents) {
			if (ident !== "x" && !paramIds.has(ident)) {
				problems.push(
					`${label} references unknown identifier "${ident}". Allowed: x${paramIds.size > 0 ? `, ${[...paramIds].join(", ")}` : ""}`,
				);
			}
		}
		if (problems.length > 0) return;

		const defaults = defaultParameterValues(spec);
		const sampleCount = 60;
		let finiteCount = 0;
		const vars: Record<string, number> = { ...defaults, x: spec.axes.xMin };
		for (let i = 0; i < sampleCount; i++) {
			vars.x = spec.axes.xMin + ((spec.axes.xMax - spec.axes.xMin) * i) / (sampleCount - 1);
			const y = evaluateAst(ast, vars);
			if (Number.isFinite(y)) finiteCount++;
		}
		if (finiteCount < Math.ceil(sampleCount * 0.95)) {
			problems.push(
				`${label} produced non-finite values (${sampleCount - finiteCount}/${sampleCount} samples NaN/Infinity) at default parameters`,
			);
		}
	};

	checkExpr("model.expression", spec.model.expression);
	const secondary = resolveSecondarySeries(spec);
	if (secondary) {
		checkExpr("secondarySeries.expression", secondary.expression);
	}

	return { ok: problems.length === 0, problems };
}

// ─── Honest Geometric Prediction Comparison ──────────────────────────────────

function normalizeAndSortPoints(points: ReadonlyArray<{ x: number; y: number }>): MicroLabPoint[] {
	const finite = points.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
	if (finite.length === 0) return [];
	const sorted = [...finite].sort((a, b) => a.x - b.x);
	const deduped: MicroLabPoint[] = [];
	for (const pt of sorted) {
		const prev = deduped[deduped.length - 1];
		if (prev && Math.abs(pt.x - prev.x) < 1e-9) {
			prev.y = (prev.y + pt.y) / 2;
		} else {
			deduped.push({ x: pt.x, y: pt.y });
		}
	}
	return deduped;
}

export function interpolateCurveAt(sortedPoints: ReadonlyArray<MicroLabPoint>, x: number): number {
	if (sortedPoints.length === 0) return 0;
	if (sortedPoints.length === 1 || x <= sortedPoints[0]!.x) return sortedPoints[0]!.y;
	const last = sortedPoints[sortedPoints.length - 1]!;
	if (x >= last.x) return last.y;

	let lo = 0;
	let hi = sortedPoints.length - 1;
	while (hi - lo > 1) {
		const mid = (lo + hi) >> 1;
		if (sortedPoints[mid]!.x <= x) lo = mid;
		else hi = mid;
	}
	const p0 = sortedPoints[lo]!;
	const p1 = sortedPoints[hi]!;
	const dx = p1.x - p0.x;
	if (dx <= 1e-12) return p0.y;
	const t = (x - p0.x) / dx;
	return p0.y + t * (p1.y - p0.y);
}

function smoothValues(ys: readonly number[]): number[] {
	if (ys.length < 3) return [...ys];
	return ys.map((y, idx) => {
		if (idx === 0) return 0.7 * y + 0.3 * ys[1]!;
		if (idx === ys.length - 1) return 0.7 * y + 0.3 * ys[ys.length - 2]!;
		return 0.25 * ys[idx - 1]! + 0.5 * y + 0.25 * ys[idx + 1]!;
	});
}

function detectCurveFeature(
	xs: readonly number[],
	simYs: readonly number[],
	drawnYs: readonly number[],
): { kind: "peak" | "inflection"; simX: number; predX: number } {
	const n = xs.length;
	if (n < 4) {
		return { kind: "inflection", simX: xs[0] ?? 0, predX: xs[0] ?? 0 };
	}

	const smoothedDrawn = smoothValues(smoothValues(drawnYs));
	const simMin = Math.min(...simYs);
	const simMax = Math.max(...simYs);
	const simRange = simMax - simMin;
	const endMin = Math.min(simYs[0]!, simYs[n - 1]!);
	const endMax = Math.max(simYs[0]!, simYs[n - 1]!);

	let simMaxIdx = 0;
	let simMinIdx = 0;
	for (let i = 1; i < n; i++) {
		if (simYs[i]! > simYs[simMaxIdx]!) simMaxIdx = i;
		if (simYs[i]! < simYs[simMinIdx]!) simMinIdx = i;
	}

	const hasInteriorPeak =
		simMaxIdx > 1 && simMaxIdx < n - 2 && simRange > 1e-6 && simYs[simMaxIdx]! - endMax > 0.08 * simRange;
	const hasInteriorTrough =
		simMinIdx > 1 && simMinIdx < n - 2 && simRange > 1e-6 && endMin - simYs[simMinIdx]! > 0.08 * simRange;

	if (hasInteriorPeak) {
		let predMaxIdx = 0;
		for (let i = 1; i < n; i++) {
			if (smoothedDrawn[i]! > smoothedDrawn[predMaxIdx]!) predMaxIdx = i;
		}
		return { kind: "peak", simX: xs[simMaxIdx]!, predX: xs[predMaxIdx]! };
	}
	if (hasInteriorTrough) {
		let predMinIdx = 0;
		for (let i = 1; i < n; i++) {
			if (smoothedDrawn[i]! < smoothedDrawn[predMinIdx]!) predMinIdx = i;
		}
		return { kind: "peak", simX: xs[simMinIdx]!, predX: xs[predMinIdx]! };
	}

	// Monotonic or step/relaxation curve: locate interior steepest S-inflection |dy/dx|,
	// or fall back to maximum-curvature kink/knee |d²y/dx²| when slope peaks at a boundary.
	const transitionFeatureX = (ys: readonly number[]): number => {
		const stride = Math.max(1, Math.min(3, Math.floor(n / 20)));
		let bestSlopeIdx = stride;
		let bestSlope = -1;
		for (let i = stride; i < n - stride; i++) {
			const dx = xs[i + stride]! - xs[i - stride]!;
			if (Math.abs(dx) <= 1e-12) continue;
			const slope = Math.abs((ys[i + stride]! - ys[i - stride]!) / dx);
			if (slope > bestSlope) {
				bestSlope = slope;
				bestSlopeIdx = i;
			}
		}

		// If steepest slope is strictly interior (e.g., logistic / Arrhenius S-curve), use it.
		const edgeMargin = stride * 2 + 1;
		if (bestSlopeIdx > edgeMargin && bestSlopeIdx < n - 1 - edgeMargin) {
			return xs[bestSlopeIdx]!;
		}

		// Otherwise slope is monotonic to an endpoint (e.g., post-gel kink or Bayes knee):
		// locate the sharpest interior slope change |d²y/dx²|.
		let bestCurvIdx = Math.floor(n / 2);
		let bestCurv = -1;
		for (let i = stride; i < n - stride; i++) {
			const curv = Math.abs(ys[i + stride]! - 2 * ys[i]! + ys[i - stride]!);
			if (curv > bestCurv) {
				bestCurv = curv;
				bestCurvIdx = i;
			}
		}
		return xs[bestCurvIdx]!;
	};

	return {
		kind: "inflection",
		simX: transitionFeatureX(simYs),
		predX: transitionFeatureX(smoothedDrawn),
	};
}

function fmtNum(v: number): string {
	const abs = Math.abs(v);
	if (abs >= 100) return v.toFixed(0);
	if (abs >= 10) return v.toFixed(1);
	return v.toFixed(2);
}

export interface ComparePredictionOptions {
	markedInflectionX?: number | null;
	locale?: MicroLabLocale;
}

export function comparePredictionCurve(
	drawnPoints: ReadonlyArray<{ x: number; y: number }>,
	simulatedPoints: ReadonlyArray<{ x: number; y: number }>,
	ySpan: number,
	options: ComparePredictionOptions = {},
): MicroLabComparison {
	const locale = options.locale ?? "zh-CN";
	const safeYSpan = Number.isFinite(ySpan) && Math.abs(ySpan) > 1e-9 ? Math.abs(ySpan) : 1;
	const drawn = normalizeAndSortPoints(drawnPoints);
	const sim = normalizeAndSortPoints(simulatedPoints);

	if (drawn.length < 2 || sim.length < 2) {
		const fallbackDiagnostics: Record<MicroLabLocale, string> = {
			"zh-CN": "绘制的预测采样点不足，尚无法进行几何曲线比对。",
			en: "Too few drawn prediction points to compute a geometric curve comparison.",
		};
		return {
			shapeCorrelation: 0,
			normalizedRmse: 1,
			peakOrInflectionDeltaX: 0,
			featureKind: "inflection",
			predictedFeatureX: drawn[0]?.x ?? 0,
			simulatedFeatureX: sim[0]?.x ?? 0,
			markedInflectionDeltaX: null,
			maxGapRegion: { xStart: sim[0]?.x ?? 0, xEnd: sim[sim.length - 1]?.x ?? 1, xCenter: sim[0]?.x ?? 0, maxAbsDeltaY: 0 },
			verdict: "partial",
			diagnostic: fallbackDiagnostics[locale],
			diagnostics: fallbackDiagnostics,
		};
	}

	const overlapMinX = Math.max(drawn[0]!.x, sim[0]!.x);
	const overlapMaxX = Math.min(drawn[drawn.length - 1]!.x, sim[sim.length - 1]!.x);
	const domainMinX = overlapMaxX > overlapMinX + 1e-9 ? overlapMinX : sim[0]!.x;
	const domainMaxX = overlapMaxX > overlapMinX + 1e-9 ? overlapMaxX : sim[sim.length - 1]!.x;
	const xSpan = Math.max(1e-9, sim[sim.length - 1]!.x - sim[0]!.x);

	const gridCount = 80;
	const xs: number[] = [];
	const dYs: number[] = [];
	const sYs: number[] = [];
	for (let i = 0; i < gridCount; i++) {
		const x = domainMinX + ((domainMaxX - domainMinX) * i) / (gridCount - 1);
		xs.push(x);
		dYs.push(interpolateCurveAt(drawn, x));
		sYs.push(interpolateCurveAt(sim, x));
	}

	// 1. Normalized RMSE in [0, 1]
	let sqErrSum = 0;
	let maxAbsDeltaY = -1;
	let maxGapIdx = 0;
	const absDiffs: number[] = [];
	for (let i = 0; i < gridCount; i++) {
		const diff = Math.abs(dYs[i]! - sYs[i]!);
		absDiffs.push(diff);
		sqErrSum += diff * diff;
		if (diff > maxAbsDeltaY) {
			maxAbsDeltaY = diff;
			maxGapIdx = i;
		}
	}
	const rmse = Math.sqrt(sqErrSum / gridCount);
	const normalizedRmse = Math.min(1, Math.max(0, rmse / safeYSpan));

	// 2. Pearson shape correlation in [-1, 1]
	const meanD = dYs.reduce((acc, v) => acc + v, 0) / gridCount;
	const meanS = sYs.reduce((acc, v) => acc + v, 0) / gridCount;
	let cov = 0;
	let varD = 0;
	let varS = 0;
	for (let i = 0; i < gridCount; i++) {
		const dd = dYs[i]! - meanD;
		const ds = sYs[i]! - meanS;
		cov += dd * ds;
		varD += dd * dd;
		varS += ds * ds;
	}
	const stdD = Math.sqrt(varD / gridCount);
	const stdS = Math.sqrt(varS / gridCount);
	const flatThreshold = 0.015 * safeYSpan;

	let shapeCorrelation: number;
	if (stdD < flatThreshold && stdS < flatThreshold) {
		shapeCorrelation = Math.max(-1, Math.min(1, 1 - 2 * normalizedRmse));
	} else if (stdD < flatThreshold || stdS < flatThreshold) {
		shapeCorrelation = 0;
	} else {
		shapeCorrelation = Math.max(-1, Math.min(1, cov / Math.sqrt(varD * varS)));
	}

	// 3. Peak or steepest-slope inflection delta X
	const feature = detectCurveFeature(xs, sYs, dYs);
	const peakOrInflectionDeltaX = feature.predX - feature.simX;
	const markedInflectionDeltaX =
		typeof options.markedInflectionX === "number" && Number.isFinite(options.markedInflectionX)
			? options.markedInflectionX - feature.simX
			: null;

	// 4. Region of maximum intuition gap (contiguous interval >= 65% of peak gap, or minimum 8% x-band)
	const bandThreshold = Math.max(maxAbsDeltaY * 0.65, 1e-6);
	let leftIdx = maxGapIdx;
	let rightIdx = maxGapIdx;
	while (leftIdx > 0 && absDiffs[leftIdx - 1]! >= bandThreshold) leftIdx--;
	while (rightIdx < gridCount - 1 && absDiffs[rightIdx + 1]! >= bandThreshold) rightIdx++;
	if (rightIdx - leftIdx < 4) {
		leftIdx = Math.max(0, maxGapIdx - 3);
		rightIdx = Math.min(gridCount - 1, maxGapIdx + 3);
	}
	const maxGapRegion: MicroLabGapRegion = {
		xStart: xs[leftIdx]!,
		xEnd: xs[rightIdx]!,
		xCenter: xs[maxGapIdx]!,
		maxAbsDeltaY,
	};

	// 5. Verdict classification & honest geometric diagnostics
	let verdict: MicroLabVerdict;
	if (shapeCorrelation <= -0.2 || (shapeCorrelation < 0.12 && normalizedRmse > 0.42)) {
		verdict = "inverted_intuition";
	} else if (shapeCorrelation >= 0.75 && normalizedRmse <= 0.22) {
		verdict = "aligned";
	} else {
		verdict = "partial";
	}

	const rText = shapeCorrelation.toFixed(2);
	const rmsePct = `${(normalizedRmse * 100).toFixed(1)}%`;
	const deltaSign = peakOrInflectionDeltaX >= 0 ? "+" : "";
	const deltaText = `${deltaSign}${fmtNum(peakOrInflectionDeltaX)}`;
	const gapRangeText = `[${fmtNum(maxGapRegion.xStart)}, ${fmtNum(maxGapRegion.xEnd)}]`;
	const featureZh = feature.kind === "peak" ? "极值峰位" : "陡变转折点";
	const featureEn = feature.kind === "peak" ? "extremum peak" : "steepest transition";

	let diagnostics: Record<MicroLabLocale, string>;
	if (verdict === "aligned") {
		diagnostics = {
			"zh-CN": `几何曲线比对：预测曲线与仿真整体走势吻合（r = ${rText}，均方偏差 ${rmsePct}），${featureZh}位置偏差 Δx = ${deltaText}。拖动下方参数滑块可检验边界条件改变时该走势是否依然成立。`,
			en: `Geometric curve check: predicted trajectory aligns with the simulated curve (r = ${rText}, normalized RMSE ${rmsePct}), with ${featureEn} offset Δx = ${deltaText}. Drag the parameter sliders below to test how boundary shifts deform this curve.`,
		};
	} else if (verdict === "inverted_intuition") {
		diagnostics = {
			"zh-CN": `几何曲线比对：预测走势与仿真方向相反（r = ${rText}，均方偏差 ${rmsePct}），最大反差集中在 x ∈ ${gapRangeText}。重点对照该区间内的主导耦合项。`,
			en: `Geometric curve check: predicted trend moves opposite to the simulation (r = ${rText}, normalized RMSE ${rmsePct}), with maximum divergence across x ∈ ${gapRangeText}. Inspect the governing term active in that interval.`,
		};
	} else {
		const shiftDominated = Math.abs(peakOrInflectionDeltaX) > 0.14 * xSpan;
		diagnostics = shiftDominated
			? {
					"zh-CN": `几何曲线比对：定性方向部分一致（r = ${rText}），但${featureZh}位置偏移了 Δx = ${deltaText}（预测在 x = ${fmtNum(feature.predX)}，仿真在 x = ${fmtNum(feature.simX)}），最大偏差位于 x ∈ ${gapRangeText}。`,
					en: `Geometric curve check: qualitative trend partially matches (r = ${rText}), but the ${featureEn} shifted by Δx = ${deltaText} (predicted near x = ${fmtNum(feature.predX)} vs. simulated x = ${fmtNum(feature.simX)}), peaking across x ∈ ${gapRangeText}.`,
				}
			: {
					"zh-CN": `几何曲线比对：走势方向接近（r = ${rText}），但在 x ∈ ${gapRangeText} 区间存在明显曲率或幅值落差（均方偏差 ${rmsePct}，${featureZh}偏差 Δx = ${deltaText}）。`,
					en: `Geometric curve check: overall direction tracks (r = ${rText}), with a curvature or magnitude gap across x ∈ ${gapRangeText} (normalized RMSE ${rmsePct}, ${featureEn} offset Δx = ${deltaText}).`,
				};
	}

	return {
		shapeCorrelation,
		normalizedRmse,
		peakOrInflectionDeltaX,
		featureKind: feature.kind,
		predictedFeatureX: feature.predX,
		simulatedFeatureX: feature.simX,
		markedInflectionDeltaX,
		maxGapRegion,
		verdict,
		diagnostic: diagnostics[locale],
		diagnostics,
	};
}

// ─── 4 Rich Built-in Bilingual Micro-Labs + Deterministic Synthesizer ────────

export const BUILTIN_MICRO_LABS: readonly MicroLabSpec[] = [
	{
		id: "epoxy-cure-stress",
		title: "环氧固化凝胶点与残余应力演化",
		phenomenon:
			"热固性环氧树脂在交联反应（转化率 α ∈ [0, 1]）全过程中都在发生化学体积收缩，并在冷却 ΔT 时叠加玻璃态热收缩；但在跨过凝胶点 α_gel 之前，体系处于可流动的黏性液态。",
		predictionPrompt:
			"请画出残余内应力 σ 随固化转化率 α 从 0 到 1 的演化曲线，并思考：α = 0 到 α_gel 之间应力如何变化？跨过凝胶点后曲线斜率发生什么改变？",
		explanation:
			"在 α < α_gel 的溶胶阶段，低聚物链尚未形成贯穿三维网络，黏性流动瞬间松弛掉全部化学收缩，因此残余应力严格保持为 0 MPa（常见直觉误区是从 α = 0 起画成线性上升）。一旦跨过 Flory-Stockmayer 凝胶点 α_gel，无限交联网络锁死宏观形变，后续化学收缩与玻璃态冷却收缩 ΔT 共同与模量 E_glassy 耦合积分，产生明显的应力拐点与非线性攀升。",
		anchorNodeIds: ["epoxy-gel-point", "viscoelastic-stress-relaxation", "cure-shrinkage-coupling"],
		axes: {
			xLabel: "固化转化率 α",
			xMin: 0,
			xMax: 1,
			yLabel: "残余内应力 σ",
			yUnit: "MPa",
			yMin: 0,
			yMax: 45,
		},
		parameters: [
			{
				id: "alpha_gel",
				label: "凝胶点转化率 α_gel",
				min: 0.3,
				max: 0.8,
				step: 0.02,
				defaultValue: 0.58,
			},
			{
				id: "E_glassy",
				label: "玻璃态模量标度 E",
				unit: "GPa",
				min: 1.0,
				max: 4.5,
				step: 0.1,
				defaultValue: 2.8,
			},
			{
				id: "k_chem",
				label: "化学收缩系数 k_chem",
				min: 0.01,
				max: 0.08,
				step: 0.005,
				defaultValue: 0.045,
			},
			{
				id: "deltaT",
				label: "冷却温差 ΔT",
				unit: "K",
				min: 20,
				max: 140,
				step: 5,
				defaultValue: 80,
			},
		],
		model: {
			label: "凝胶后耦合残余应力",
			expression:
				"step(x - alpha_gel) * E_glassy * (110 * k_chem * (x - alpha_gel) + 0.042 * deltaT * pow(max(0, x - alpha_gel) / max(0.12, 1 - alpha_gel), 1.3))",
			secondarySeries: {
				label: "无液态松弛线性外推（误区参考）",
				expression: "E_glassy * (110 * k_chem * x + 0.042 * deltaT * x)",
			},
		},
		secondarySeries: {
			label: "无液态松弛线性外推（误区参考）",
			expression: "E_glassy * (110 * k_chem * x + 0.042 * deltaT * x)",
		},
		translations: {
			"zh-CN": {
				title: "环氧固化凝胶点与残余应力演化",
				phenomenon:
					"热固性环氧树脂在交联反应（转化率 α ∈ [0, 1]）全过程中都在发生化学体积收缩，并在冷却 ΔT 时叠加玻璃态热收缩；但在跨过凝胶点 α_gel 之前，体系处于可流动的黏性液态。",
				predictionPrompt:
					"请画出残余内应力 σ 随固化转化率 α 从 0 到 1 的演化曲线，并标出应力开始积累的关键拐点 α_gel。",
				explanation:
					"在 α < α_gel 的溶胶阶段，低聚物尚未形成贯穿网络，黏性流动松弛掉全部化学收缩，残余应力保持为 0 MPa。跨过凝胶点 α_gel 后，三维网络锁定形变，后续化学收缩 k_chem 与热失配 ΔT 乘以模量 E_glassy 持续积分，形成鲜明的零平台→陡升折线。",
				axes: { xLabel: "固化转化率 α", yLabel: "残余内应力 σ" },
				parameterLabels: {
					alpha_gel: "凝胶点转化率 α_gel",
					E_glassy: "玻璃态模量标度 E",
					k_chem: "化学收缩系数 k_chem",
					deltaT: "冷却温差 ΔT",
				},
				primaryLabel: "凝胶后耦合残余应力",
				secondaryLabel: "无液态松弛线性假设",
			},
			en: {
				title: "Epoxy Gel Point & Cure Residual Stress",
				phenomenon:
					"Thermoset epoxy shrinks chemically throughout cross-linking (conversion α ∈ [0, 1]) and contracts thermally by ΔT upon cooling, yet remains an uncrosslinked viscous liquid prior to the gel point α_gel.",
				predictionPrompt:
					"Sketch how residual stress σ evolves across conversion α from 0 to 1, and mark the critical onset α_gel where stress begins locking in.",
				explanation:
					"Below α_gel (the sol regime), viscous flow relaxes chemical shrinkage instantaneously, holding residual stress at 0 MPa — contrary to the linear-from-zero intuition. Once α crosses the Flory-Stockmayer gel point α_gel, the percolated network arrests flow and integrates post-gel chemical shrinkage (k_chem) plus thermal mismatch (ΔT) scaled by glassy modulus E_glassy.",
				axes: { xLabel: "Conversion α", yLabel: "Residual Stress σ" },
				parameterLabels: {
					alpha_gel: "Gel conversion α_gel",
					E_glassy: "Glassy modulus E",
					k_chem: "Cure shrinkage k_chem",
					deltaT: "Cooling ΔT",
				},
				primaryLabel: "Post-gel coupled stress",
				secondaryLabel: "Unrelaxed linear assumption",
			},
		},
	},
	{
		id: "bayes-posterior-shift",
		title: "贝叶斯基础率谬误与似然更新",
		phenomenon:
			"一项检测的检出敏感度为 P(+|H) = 0.95，假阳性率为 P(+|¬H) = 0.08。当被测群体的先验基础率 P(H) 从 0 变化到 1 时，单次阳性结果对应的真实患病/缺陷后验概率 P(H|+) 如何变化？",
		predictionPrompt:
			"请画出阳性后验概率 P(H|+) 随先验基础率 x = P(H) ∈ [0, 1] 的关系曲线。注意观察低基础率（如 x = 0.05）区域！",
		explanation:
			"直觉常把 P(+|H) = 0.95 误当作 P(H|+) ≈ 0.95（基础率忽视）。实际上后验由真阳性 x·likelihood 与假阳性 (1 − x)·falseAlarm 的比值决定：当基础率 x 很低且假阳性率非零时，假阳性人数远多于真阳性，导致曲线在低 x 区段取决于似然比 likelihood/falseAlarm 的初始斜率，而非直接跃升至 0.95。",
		anchorNodeIds: ["bayes-rule-odds", "base-rate-neglect", "likelihood-ratio-gain"],
		axes: {
			xLabel: "先验基础率 P(H)",
			xMin: 0,
			xMax: 1,
			yLabel: "阳性后验概率 P(H|+)",
			yMin: 0,
			yMax: 1,
		},
		parameters: [
			{
				id: "likelihood",
				label: "检出敏感度 P(+|H)",
				min: 0.5,
				max: 0.99,
				step: 0.01,
				defaultValue: 0.95,
			},
			{
				id: "falseAlarm",
				label: "假阳性率 P(+|¬H)",
				min: 0.01,
				max: 0.3,
				step: 0.01,
				defaultValue: 0.08,
			},
		],
		model: {
			label: "贝叶斯后验概率 P(H|+)",
			expression: "(x * likelihood) / max(0.0001, x * likelihood + (1 - x) * falseAlarm)",
			secondarySeries: {
				label: "无信息先验对角线 y = x",
				expression: "x",
			},
		},
		secondarySeries: {
			label: "无信息先验对角线 y = x",
			expression: "x",
		},
		translations: {
			"zh-CN": {
				title: "贝叶斯基础率谬误与似然更新",
				phenomenon:
					"一项检测的检出敏感度为 P(+|H) = 0.95，假阳性率为 P(+|¬H) = 0.08。当先验基础率 P(H) 从 0 变化到 1 时，阳性结果的后验概率 P(H|+) 如何变化？",
				predictionPrompt:
					"请画出阳性后验概率 P(H|+) 随先验基础率 x ∈ [0, 1] 的曲线，留意低先验区的凹向弯曲程度。",
				explanation:
					"后验概率 P(H|+) = x·L / (x·L + (1−x)·F) 受似然比 L/F 控制。当先验基础率极低（如 x = 0.05）时，庞大的阴性基数乘以 8% 假阳性率会稀释真阳性，使 P(H|+) 仅约 0.38，远低于直觉预期的 0.95；降低 falseAlarm 滑块可显著陡化低先验区的爬升拐点。",
				axes: { xLabel: "先验基础率 P(H)", yLabel: "阳性后验概率 P(H|+)" },
				parameterLabels: {
					likelihood: "检出敏感度 P(+|H)",
					falseAlarm: "假阳性率 P(+|¬H)",
				},
				primaryLabel: "贝叶斯后验 P(H|+)",
				secondaryLabel: "无信息对角线 y = x",
			},
			en: {
				title: "Base-Rate Neglect & Bayesian Posterior Shift",
				phenomenon:
					"A diagnostic test has sensitivity P(+|H) = 0.95 and false-alarm rate P(+|¬H) = 0.08. As prior prevalence P(H) sweeps from 0 to 1, how does posterior probability P(H|+) behave?",
				predictionPrompt:
					"Draw posterior probability P(H|+) across prior base rate x ∈ [0, 1], paying close attention to the low-prevalence regime near x = 0.05.",
				explanation:
					"Base-rate neglect tempts us to equate 95% sensitivity with ~95% posterior probability. In reality P(H|+) = x·L / (x·L + (1−x)·F): at x = 0.05 with an 8% false-alarm rate, false positives rival true positives, pulling the posterior down to ~0.38. Lowering falseAlarm dramatically sharpens the upward bend.",
				axes: { xLabel: "Prior Base Rate P(H)", yLabel: "Posterior P(H|+)" },
				parameterLabels: {
					likelihood: "Sensitivity P(+|H)",
					falseAlarm: "False-alarm rate P(+|¬H)",
				},
				primaryLabel: "Bayesian posterior P(H|+)",
				secondaryLabel: "Uninformative prior y = x",
			},
		},
	},
	{
		id: "le-chatelier-relaxation",
		title: "勒夏特列浓度脉冲与平衡弛豫",
		phenomenon:
			"可逆一级反应 A ⇌ B（正向速率常数 k_f，逆向速率常数 k_r）初始处于平衡浓度 [A]_0 = 0.80 mol/L。在 t = 1.0 s 瞬间注入 ΔC_0 的反应物 A 脉冲。",
		predictionPrompt:
			"请画出 t ∈ [0, 10] s 内反应物浓度 [A](t) 的时间响应曲线：t = 1 s 阶跃后，[A] 最终会回到原来的 0.80 mol/L 吗？",
		explanation:
			"勒夏特列原理常被误读为“完全抵消扰动回到原值”。实际上质量守恒使总浓度增加了 ΔC_0，体系以总弛豫速率 (k_f + k_r) 指数衰减至更高的新平衡平台 [A]_eq' = 0.80 + ΔC_0 · k_r / (k_f + k_r)：正向反应只能部分消耗注入量，绝不会跌回初始基线。",
		anchorNodeIds: ["le-chatelier-partial-offset", "reversible-relaxation-rate", "mass-balance-shift"],
		axes: {
			xLabel: "反应时间 t",
			xUnit: "s",
			xMin: 0,
			xMax: 10,
			yLabel: "反应物浓度 [A]",
			yUnit: "mol/L",
			yMin: 0,
			yMax: 2.2,
		},
		parameters: [
			{
				id: "deltaC",
				label: "注入脉冲 ΔC_0",
				unit: "mol/L",
				min: 0.2,
				max: 1.2,
				step: 0.05,
				defaultValue: 0.8,
			},
			{
				id: "kf",
				label: "正向速率常数 k_f",
				unit: "1/s",
				min: 0.1,
				max: 1.5,
				step: 0.05,
				defaultValue: 0.55,
			},
			{
				id: "kr",
				label: "逆向速率常数 k_r",
				unit: "1/s",
				min: 0.1,
				max: 1.5,
				step: 0.05,
				defaultValue: 0.25,
			},
		],
		model: {
			label: "瞬态反应物浓度 [A](t)",
			expression:
				"0.8 + step(x - 1) * deltaC * (kr / (kf + kr) + (kf / (kf + kr)) * exp(-(kf + kr) * max(0, x - 1)))",
			secondarySeries: {
				label: "扰动后新平衡渐近线",
				expression: "0.8 + step(x - 1) * deltaC * (kr / (kf + kr))",
			},
		},
		secondarySeries: {
			label: "扰动后新平衡渐近线",
			expression: "0.8 + step(x - 1) * deltaC * (kr / (kf + kr))",
		},
		translations: {
			"zh-CN": {
				title: "勒夏特列浓度脉冲与平衡弛豫",
				phenomenon:
					"可逆反应 A ⇌ B 初始平衡于 [A]_0 = 0.80 mol/L。在 t = 1.0 s 瞬间注入 ΔC_0 的反应物 A 后，系统向新平衡弛豫。",
				predictionPrompt:
					"请画出 t ∈ [0, 10] s 内 [A](t) 的演化曲线：注意 t = 1 s 的脉冲尖峰、衰减快慢，以及最终停留在哪个渐近高度。",
				explanation:
					"“减弱扰动”不等于“消除扰动”：注入 ΔC_0 提高了体系总物料守恒上限，[A](t) 以特征弛豫速率 λ = k_f + k_r（正向与逆向之和！）指数回落，最终稳定在高于 0.80 的新平台 0.80 + ΔC_0·k_r/(k_f + k_r)。",
				axes: { xLabel: "反应时间 t", yLabel: "反应物浓度 [A]" },
				parameterLabels: {
					deltaC: "注入脉冲 ΔC_0",
					kf: "正向速率常数 k_f",
					kr: "逆向速率常数 k_r",
				},
				primaryLabel: "瞬态浓度 [A](t)",
				secondaryLabel: "新平衡渐近线",
			},
			en: {
				title: "Le Chatelier Perturbation & Equilibrium Relaxation",
				phenomenon:
					"Reversible reaction A ⇌ B sits at equilibrium [A]_0 = 0.80 mol/L until a concentration pulse ΔC_0 of reactant A is injected at t = 1.0 s.",
				predictionPrompt:
					"Draw reactant concentration [A](t) from t = 0 to 10 s: after the spike at t = 1 s, does [A] return to 0.80 mol/L or settle at a shifted plateau?",
				explanation:
					"Le Chatelier's principle moderates a perturbation rather than erasing it. Because total mass [A] + [B] increased by ΔC_0, [A](t) decays exponentially at the combined rate λ = k_f + k_r toward a higher equilibrium plateau 0.80 + ΔC_0·k_r/(k_f + k_r), never returning to 0.80 mol/L.",
				axes: { xLabel: "Time t", yLabel: "Concentration [A]" },
				parameterLabels: {
					deltaC: "Injected pulse ΔC_0",
					kf: "Forward rate k_f",
					kr: "Reverse rate k_r",
				},
				primaryLabel: "Transient [A](t)",
				secondaryLabel: "Shifted equilibrium plateau",
			},
		},
	},
	{
		id: "arrhenius-diffusion-regime",
		title: "阿伦尼乌斯本征反应与传质受限竞争",
		phenomenon:
			"非均相催化表面反应温度 T 从 300 K 升至 900 K：表面本征化学速率按阿伦尼乌斯指数激增，但反应物穿过边界层的气膜传质速率仅随 T^0.65 缓慢增长。",
		predictionPrompt:
			"请画出表观总反应速率 r_app 随温度 T ∈ [300, 900] K 的完整曲线，并标出从动力学控制向扩散控制过渡的拐点温度。",
		explanation:
			"低温区表面本征速率极慢（r_kin ≪ r_diff），总速率遵循陡峭的阿伦尼乌斯指数上升；然而串联阻力满足 1/r_app = 1/r_kin + 1/r_diff，当高温下本征反应快于边界层供料极限 km0 时，曲线经过 S 型拐点后弯曲趋平，受困于缓慢爬升的外扩散天花板。",
		anchorNodeIds: ["arrhenius-intrinsic-rate", "series-transport-resistance", "damkohler-regime-shift"],
		axes: {
			xLabel: "反应温度 T",
			xUnit: "K",
			xMin: 300,
			xMax: 900,
			yLabel: "表观反应速率 r_app",
			yUnit: "mol/(m²·s)",
			yMin: 0,
			yMax: 12,
		},
		parameters: [
			{
				id: "Ea",
				label: "活化温度标度 E_a/R",
				unit: "K",
				min: 2500,
				max: 6500,
				step: 100,
				defaultValue: 4200,
			},
			{
				id: "km0",
				label: "传质极限系数 k_m0",
				unit: "mol/(m²·s)",
				min: 2.0,
				max: 11.0,
				step: 0.5,
				defaultValue: 6.5,
			},
			{
				id: "A_scale",
				label: "本征指前因子标度 A",
				min: 0.5,
				max: 3.0,
				step: 0.1,
				defaultValue: 1.4,
			},
		],
		model: {
			label: "串联表观反应速率 r_app",
			expression:
				"((A_scale * 12000 * exp(-Ea / x)) * (km0 * pow(x / 500, 0.65))) / ((A_scale * 12000 * exp(-Ea / x)) + (km0 * pow(x / 500, 0.65)))",
			secondarySeries: {
				label: "无传质受限纯本征阿伦尼乌斯（截断显示）",
				expression: "min(12, A_scale * 12000 * exp(-Ea / x))",
			},
		},
		secondarySeries: {
			label: "无传质受限纯本征阿伦尼乌斯（截断显示）",
			expression: "min(12, A_scale * 12000 * exp(-Ea / x))",
		},
		translations: {
			"zh-CN": {
				title: "阿伦尼乌斯本征反应与传质受限竞争",
				phenomenon:
					"催化反应温度 T 从 300 K 升至 900 K：本征表面速率按 exp(−E_a/RT) 指数倍增，而边界层传质供料受限于 k_m0·(T/500)^0.65。",
				predictionPrompt:
					"请画出表观反应速率 r_app 随温度 T ∈ [300, 900] K 的曲线，并标出控制机理切换的 S 型拐点。",
				explanation:
					"串联过程总阻力相加（1/r_app = 1/r_kin + 1/r_diff），总速率始终由最慢的一步卡住瓶颈：低温区受活化能 E_a 控制呈指数起飞，跨过 Damköhler 过渡温区后迅速弯折，被边界层传质上限 k_m0 封顶。",
				axes: { xLabel: "反应温度 T", yLabel: "表观反应速率 r_app" },
				parameterLabels: {
					Ea: "活化温度 E_a/R",
					km0: "传质极限系数 k_m0",
					A_scale: "指前因子标度 A",
				},
				primaryLabel: "表观速率 r_app",
				secondaryLabel: "纯本征阿伦尼乌斯外推",
			},
			en: {
				title: "Arrhenius Intrinsic Rate vs. Mass-Transfer Regime",
				phenomenon:
					"As catalytic temperature T rises from 300 K to 900 K, intrinsic surface kinetics surge exponentially via exp(−E_a/RT) while boundary-layer mass transfer grows gently as k_m0·(T/500)^0.65.",
				predictionPrompt:
					"Sketch apparent reaction rate r_app across T ∈ [300, 900] K and mark the inflection temperature where kinetic control hands off to diffusion control.",
				explanation:
					"Resistances in series add (1/r_app = 1/r_kin + 1/r_diff), so the slower step governs. At low T, surface activation E_a dominates with exponential curvature; past the inflection temperature, boundary-layer supply k_m0 bottlenecks the catalyst and bends the curve into a mass-transfer ceiling.",
				axes: { xLabel: "Temperature T", yLabel: "Apparent Rate r_app" },
				parameterLabels: {
					Ea: "Activation temp E_a/R",
					km0: "Mass-transfer coeff k_m0",
					A_scale: "Pre-exponential scale A",
				},
				primaryLabel: "Apparent rate r_app",
				secondaryLabel: "Intrinsic Arrhenius (unbounded)",
			},
		},
	},
];

export function localizeMicroLabSpec(spec: MicroLabSpec, locale: MicroLabLocale): MicroLabSpec {
	const overlay = spec.translations?.[locale];
	if (!overlay) return spec;
	const secondary = resolveSecondarySeries(spec);
	const localizedSecondary = secondary
		? {
				...secondary,
				label: overlay.secondaryLabel ?? secondary.label,
			}
		: undefined;
	return {
		...spec,
		title: overlay.title,
		phenomenon: overlay.phenomenon,
		predictionPrompt: overlay.predictionPrompt,
		explanation: overlay.explanation,
		axes: overlay.axes
			? {
					...spec.axes,
					xLabel: overlay.axes.xLabel,
					yLabel: overlay.axes.yLabel,
				}
			: spec.axes,
		parameters: overlay.parameterLabels
			? spec.parameters.map((p) => ({
					...p,
					label: overlay.parameterLabels?.[p.id] ?? p.label,
				}))
			: spec.parameters,
		model: {
			...spec.model,
			...(overlay.primaryLabel ? { label: overlay.primaryLabel } : {}),
			...(localizedSecondary ? { secondarySeries: localizedSecondary } : {}),
		},
		...(localizedSecondary ? { secondarySeries: localizedSecondary } : {}),
	};
}

export function getBuiltinMicroLab(id: string, locale?: MicroLabLocale): MicroLabSpec | undefined {
	const found = BUILTIN_MICRO_LABS.find((lab) => lab.id === id);
	if (!found) return undefined;
	return locale ? localizeMicroLabSpec(found, locale) : found;
}

export function synthesizeMicroLabForNode(
	node: { id: string; name: string; statement: string },
	locale: MicroLabLocale = "zh-CN",
): MicroLabSpec {
	const corpus = `${node.id} ${node.name} ${node.statement}`.toLowerCase();

	const attachNode = (presetId: string): MicroLabSpec => {
		const base = BUILTIN_MICRO_LABS.find((item) => item.id === presetId) ?? BUILTIN_MICRO_LABS[0]!;
		const nodeLabel = node.name.trim() || node.id;
		const customized: MicroLabSpec = {
			...base,
			id: `${base.id}--${node.id.replace(/[^A-Za-z0-9_-]/g, "-")}`,
			anchorNodeIds: [node.id, ...(base.anchorNodeIds ?? []).filter((id) => id !== node.id)],
			translations: base.translations
				? {
						"zh-CN": base.translations["zh-CN"]
							? {
									...base.translations["zh-CN"],
									phenomenon: `围绕命题「${nodeLabel}」（${node.statement}）：${base.translations["zh-CN"].phenomenon}`,
								}
							: undefined,
						en: base.translations.en
							? {
									...base.translations.en,
									phenomenon: `Anchored to "${nodeLabel}" (${node.statement}): ${base.translations.en.phenomenon}`,
								}
							: undefined,
					}
				: undefined,
		};
		return localizeMicroLabSpec(customized, locale);
	};

	if (/(固化|凝胶|环氧|应力|模量|收缩|玻璃化|高分子|交联|epoxy|cure|gel|stress|modulus|viscoelastic|polymer|shrink|crosslink)/.test(corpus)) {
		return attachNode("epoxy-cure-stress");
	}
	if (/(贝叶斯|先验|后验|概率|似然|假阳|基础率|检出|诊断|bayes|prior|posterior|probability|likelihood|prevalence|false.?alarm|diagnostic)/.test(corpus)) {
		return attachNode("bayes-posterior-shift");
	}
	if (/(平衡|勒夏特列|弛豫|浓度|可逆|扰动|衰减|阻尼|equilibrium|chatelier|relaxation|reversible|concentration|perturbation|damping)/.test(corpus)) {
		return attachNode("le-chatelier-relaxation");
	}
	if (/(阿伦尼乌斯|速率|活化能|扩散|传质|动力学|催化|温度|受限|arrhenius|kinetics|activation|diffusion|mass.?transfer|cataly|rate|temperature)/.test(corpus)) {
		return attachNode("arrhenius-diffusion-regime");
	}

	// Deterministic general threshold-saturation & marginal-cost trade-off lab for any proposition node
	const cleanSlug = node.id.replace(/[^A-Za-z0-9_-]/g, "-") || "node";
	const titleName = node.name.trim() || node.id;
	const statementText = node.statement.trim() || titleName;

	const genericSpec: MicroLabSpec = {
		id: `threshold-response--${cleanSlug}`,
		title: `${titleName}：阈值激活与边际损耗权衡`,
		phenomenon: `针对命题「${titleName}」（${statementText}）：当驱动输入强度 x 从 0 增至 10 时，系统的非线性阈值增益与线性过载损耗共同决定净响应输出。`,
		predictionPrompt:
			"请画出净响应 y 随输入强度 x ∈ [0, 10] 的曲线：它会一直单调递增，还是在跨过激活阈值后因边际损耗而出现极值峰并回落？",
		explanation:
			"净响应由 S 型阈值激活项 gain·logistic(steepness·(x − threshold)) 与线性边际损耗 drag·x 竞争决定：在 x < threshold 时激活尚未启动；跨过阈值区间后收益陡增并达到峰值，随后饱和的增益无法抵消持续累积的 drag·x，使高输入区出现反直觉回落。",
		anchorNodeIds: [node.id],
		axes: {
			xLabel: "驱动输入强度 x",
			xMin: 0,
			xMax: 10,
			yLabel: "系统净响应 y",
			yMin: -1,
			yMax: 10,
		},
		parameters: [
			{
				id: "threshold",
				label: "激活阈值 x_0",
				min: 1.5,
				max: 7.5,
				step: 0.25,
				defaultValue: 3.5,
			},
			{
				id: "steepness",
				label: "陡峭度 k",
				min: 0.5,
				max: 3.5,
				step: 0.1,
				defaultValue: 1.6,
			},
			{
				id: "gain",
				label: "饱和增益上限 G",
				min: 3.0,
				max: 11.0,
				step: 0.5,
				defaultValue: 8.5,
			},
			{
				id: "drag",
				label: "边际过载损耗 c",
				min: 0.0,
				max: 0.6,
				step: 0.05,
				defaultValue: 0.25,
			},
		],
		model: {
			label: "净响应曲线（激活 − 损耗）",
			expression: "gain * logistic(steepness * (x - threshold)) - drag * x",
			secondarySeries: {
				label: "无边际损耗纯饱和极限",
				expression: "gain * logistic(steepness * (x - threshold))",
			},
		},
		secondarySeries: {
			label: "无边际损耗纯饱和极限",
			expression: "gain * logistic(steepness * (x - threshold))",
		},
		translations: {
			"zh-CN": {
				title: `${titleName}：阈值激活与边际损耗权衡`,
				phenomenon: `针对命题「${titleName}」（${statementText}）：当驱动输入强度 x 从 0 增至 10 时，非线性阈值增益与线性过载损耗共同决定净输出。`,
				predictionPrompt:
					"请画出净响应 y 随输入强度 x ∈ [0, 10] 的曲线，并判断激活拐点与极值峰的位置。",
				explanation:
					"净响应 y = G·logistic(k·(x − x_0)) − c·x：跨过阈值 x_0 时产生最陡上升拐点；一旦 S 型激活趋于饱和，线性损耗项 c·x 主导高输入端斜率，造成达峰后的过载回落。",
				axes: { xLabel: "驱动输入强度 x", yLabel: "系统净响应 y" },
				parameterLabels: {
					threshold: "激活阈值 x_0",
					steepness: "陡峭度 k",
					gain: "饱和增益上限 G",
					drag: "边际过载损耗 c",
				},
				primaryLabel: "净响应曲线",
				secondaryLabel: "无损耗纯饱和基线",
			},
			en: {
				title: `${titleName}: Threshold Activation vs. Marginal Drag`,
				phenomenon: `For proposition "${titleName}" (${statementText}): as driving input x increases from 0 to 10, nonlinear threshold activation competes against linear overload drag.`,
				predictionPrompt:
					"Sketch net response y across input x ∈ [0, 10]: locate both the activation threshold and whether overload drag creates a peak followed by decline.",
				explanation:
					"Net output follows y = G·logistic(k·(x − x_0)) − c·x. Steep activation occurs around x_0, but once the logistic gain saturates, linear drag c·x bends the curve past an interior peak into diminishing returns.",
				axes: { xLabel: "Driving Input x", yLabel: "Net Response y" },
				parameterLabels: {
					threshold: "Threshold x_0",
					steepness: "Steepness k",
					gain: "Saturation gain G",
					drag: "Overload drag c",
				},
				primaryLabel: "Net response",
				secondaryLabel: "Zero-drag saturation baseline",
			},
		},
	};

	return localizeMicroLabSpec(genericSpec, locale);
}
