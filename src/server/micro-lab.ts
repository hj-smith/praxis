import "./keys.ts";
import { Agent } from "@earendil-works/pi-agent-core";
import { getGraph } from "../core/graph.ts";
import type { GraphStore } from "../core/ports.ts";
import {
	BUILTIN_MICRO_LABS,
	defaultParameterValues,
	evaluateMicroLabSeries,
	getBuiltinMicroLab,
	localizeMicroLabSpec,
	synthesizeMicroLabForNode,
	validateMicroLabSpec,
	type MicroLabLocale,
	type MicroLabSpec,
} from "../core/micro-lab.ts";
import { resolveSlot } from "../core/settings-resolution.ts";
import { APP_IDENTITY, piEngineForSpec, type PiEngine } from "../agent/models.ts";
import { providerKeyPresent } from "./keys.ts";
import { stores } from "./stores.ts";

export interface MicroLabRequest {
	presetId?: string;
	nodeId?: string;
	topic?: string;
	statement?: string;
	language?: string;
	generate?: boolean;
}

export interface MicroLabResolution {
	ok: true;
	spec: MicroLabSpec;
	source: "builtin" | "generated" | "synthesized";
}

export interface MicroLabServiceDeps {
	graphStore?: Pick<GraphStore, "readNodes" | "readChains" | "readSources">;
	resolveEngine?: () => PiEngine | null;
	authorWithModel?: (promptInput: {
		id: string;
		name: string;
		statement: string;
		locale: MicroLabLocale;
	}) => Promise<unknown>;
}

function normalizeLocale(language?: string): MicroLabLocale {
	if (typeof language === "string" && language.toLowerCase().startsWith("en")) {
		return "en";
	}
	return "zh-CN";
}

function extractJsonObject(raw: string): unknown {
	const trimmed = raw.trim();
	const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const candidate = fenced ? fenced[1]!.trim() : trimmed;
	const firstBrace = candidate.indexOf("{");
	const lastBrace = candidate.lastIndexOf("}");
	const slice =
		firstBrace >= 0 && lastBrace > firstBrace ? candidate.slice(firstBrace, lastBrace + 1) : candidate;
	return JSON.parse(slice);
}

function normalizeCandidateSpec(raw: unknown, fallbackId: string, anchorNodeId?: string): unknown {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
	const obj = { ...(raw as Record<string, unknown>) };
	if (typeof obj.id !== "string" || !obj.id.trim()) {
		obj.id = fallbackId;
	}
	if (typeof obj.model === "string") {
		obj.model = { expression: obj.model };
	}
	if (anchorNodeId && !Array.isArray(obj.anchorNodeIds)) {
		obj.anchorNodeIds = [anchorNodeId];
	}
	return obj;
}

function defaultStrongEngineResolver(): PiEngine | null {
	const record = stores.settingsStore.readSettings();
	const strong = resolveSlot(record?.models?.strong);
	if (strong && providerKeyPresent(strong.provider)) {
		try {
			return piEngineForSpec(
				strong,
				true,
				undefined,
				() => stores.settingsStore.readSettings()?.models?.strong?.cacheRetention,
			);
		} catch {
			return null;
		}
	}
	// If customProvider is configured with Magpie's approved group/smart-split model, resolve it cleanly.
	const customModels = record?.customProvider?.models ?? [];
	const smartSplit = customModels.find((m) => m.id === "group/smart-split");
	if (smartSplit && providerKeyPresent("custom")) {
		try {
			return piEngineForSpec({ provider: "custom", id: "group/smart-split" }, true);
		} catch {
			return null;
		}
	}
	return null;
}

async function runMicroLabAuthorAgent(
	engine: PiEngine,
	input: { id: string; name: string; statement: string; locale: MicroLabLocale },
): Promise<unknown> {
	const langInstruction =
		input.locale === "en"
			? "Write title, phenomenon, predictionPrompt, explanation, axis labels, and parameter labels in clear English."
			: "Write title, phenomenon, predictionPrompt, explanation, axis labels, and parameter labels in clear Simplified Chinese (简体中文).";

	const systemPrompt = [
		"You author Predict → Observe → Explain Executable Micro-Labs (MicroLabSpec JSON) for engineering and scientific reasoning.",
		langInstruction,
		"Design a genuine counter-intuitive curve phenomenon (threshold onset, saturation ceiling, non-monotonic peak, base-rate bend, or relaxation plateau) where naive linear intuition fails.",
		"STRICT MATH EXPRESSION RULES:",
		"- Variable `x` sweeps from `axes.xMin` to `axes.xMax`.",
		"- Allowed identifiers: `x`, constants `pi` and `e`, and exact `parameters[i].id` names (`^[A-Za-z_][A-Za-z0-9_]*$`).",
		"- Allowed operators: `+ - * / ^` and ternary `cond ? a : b` with `< <= > >= == != && ||`.",
		"- Allowed functions: `min, max, abs, exp, log, ln, log10, sqrt, sin, cos, tanh, pow, clamp, step, smoothstep, logistic`.",
		"- Protect denominators against zero (e.g. `max(0.0001, denom)`) and negative roots (`sqrt(max(0, u))`) so all sampled points are finite.",
		"Output ONLY one valid JSON object matching MicroLabSpec: { id, title, phenomenon, predictionPrompt, explanation, anchorNodeIds, axes: { xLabel, xUnit?, xMin, xMax, yLabel, yUnit?, yMin, yMax }, parameters: [{ id, label, unit?, min, max, step, defaultValue }], model: { label?, expression, secondarySeries?: { label, expression } } }. No markdown prose outside JSON.",
	].join("\n");

	const agent = new Agent({
		identity: APP_IDENTITY,
		initialState: {
			systemPrompt,
			model: engine.model,
			thinkingLevel: engine.level,
			tools: [],
			messages: [],
		},
		streamFn: engine.streamFn,
		finishTurn: () => ({ action: "end" }),
	});

	await agent.prompt({
		role: "user",
		timestamp: Date.now(),
		content: `Target concept id: ${input.id}\nConcept title: ${input.name}\nProposition statement: ${input.statement}\n\nReturn the MicroLabSpec JSON object now.`,
	});

	const reply = agent.state.messages.findLast((m) => m.role === "assistant");
	if (!reply || reply.role !== "assistant" || reply.stopReason === "error" || reply.stopReason === "aborted") {
		throw new Error(reply?.role === "assistant" ? reply.errorMessage || "Model generation failed" : "No assistant reply");
	}
	const text = reply.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("");
	return extractJsonObject(text);
}

export function listBuiltinMicroLabs(locale?: MicroLabLocale): MicroLabSpec[] {
	return locale ? BUILTIN_MICRO_LABS.map((spec) => localizeMicroLabSpec(spec, locale)) : [...BUILTIN_MICRO_LABS];
}

export async function createOrResolveMicroLab(
	request: MicroLabRequest,
	deps: MicroLabServiceDeps = {},
): Promise<MicroLabResolution> {
	const locale = normalizeLocale(request.language);

	if (request.presetId && !request.generate) {
		const preset = getBuiltinMicroLab(request.presetId, locale);
		if (preset) {
			return { ok: true, spec: preset, source: "builtin" };
		}
	}

	const graphStore = deps.graphStore ?? stores.graphStore;
	const matchedNode = request.nodeId
		? getGraph(graphStore).nodes.find((n) => n.id === request.nodeId)
		: undefined;

	const hasTarget = Boolean(
		request.nodeId?.trim() || request.topic?.trim() || request.statement?.trim(),
	);
	if (!hasTarget) {
		const fallbackPreset =
			(request.presetId ? getBuiltinMicroLab(request.presetId, locale) : undefined) ??
			localizeMicroLabSpec(BUILTIN_MICRO_LABS[0]!, locale);
		return { ok: true, spec: fallbackPreset, source: "builtin" };
	}

	const nodeDescriptor = {
		id:
			matchedNode?.id ??
			request.nodeId?.trim() ??
			(request.topic?.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "custom-topic"),
		name: request.topic?.trim() || matchedNode?.name || request.nodeId?.trim() || "Micro-Lab",
		statement:
			request.statement?.trim() ||
			matchedNode?.statement ||
			request.topic?.trim() ||
			matchedNode?.name ||
			"",
	};

	if (request.generate) {
		try {
			const rawCandidate = deps.authorWithModel
				? await deps.authorWithModel({ ...nodeDescriptor, locale })
				: await (async () => {
						const resolveEngine = deps.resolveEngine ?? defaultStrongEngineResolver;
						const engine = resolveEngine();
						if (!engine) return null;
						return runMicroLabAuthorAgent(engine, { ...nodeDescriptor, locale });
					})();

			if (rawCandidate !== null && rawCandidate !== undefined) {
				const normalized = normalizeCandidateSpec(
					rawCandidate,
					`generated--${nodeDescriptor.id}`,
					matchedNode?.id ?? request.nodeId?.trim(),
				);
				const check = validateMicroLabSpec(normalized);
				if (check.ok) {
					const validSpec = normalized as MicroLabSpec;
					const dryRun = evaluateMicroLabSeries(validSpec, defaultParameterValues(validSpec), 120);
					if (dryRun.length >= 2 && dryRun.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))) {
						return { ok: true, spec: localizeMicroLabSpec(validSpec, locale), source: "generated" };
					}
				}
			}
		} catch {
			// Fall back cleanly to deterministic synthesis when LLM is unavailable or produces invalid math.
		}
	}

	return {
		ok: true,
		spec: synthesizeMicroLabForNode(nodeDescriptor, locale),
		source: "synthesized",
	};
}

export function microLabGetResponse(req?: Request): Response {
	let locale: MicroLabLocale | undefined;
	if (req) {
		try {
			const url = new URL(req.url);
			const lang = url.searchParams.get("language") ?? url.searchParams.get("locale");
			if (lang) locale = normalizeLocale(lang);
		} catch {
			locale = undefined;
		}
	}
	return Response.json(listBuiltinMicroLabs(locale));
}

export async function microLabPostResponse(
	req: Request,
	deps?: MicroLabServiceDeps,
): Promise<Response> {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return Response.json({ error: "Micro-Lab request body must be a JSON object" }, { status: 400 });
	}
	const payload = body as Record<string, unknown>;
	const request: MicroLabRequest = {
		presetId: typeof payload.presetId === "string" ? payload.presetId : undefined,
		nodeId: typeof payload.nodeId === "string" ? payload.nodeId : undefined,
		topic: typeof payload.topic === "string" ? payload.topic : undefined,
		statement: typeof payload.statement === "string" ? payload.statement : undefined,
		language: typeof payload.language === "string" ? payload.language : undefined,
		generate: payload.generate === true,
	};

	const result = await createOrResolveMicroLab(request, deps);
	return Response.json(result);
}
