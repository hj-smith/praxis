import type { AgentTool } from "@earendil-works/pi-agent-core";
import { invalidInputResult, toToolResult } from "../tool-execute.ts";
import { withArgumentHeal } from "./heal.ts";
import {
	defaultParameterValues,
	evaluateMicroLabSeries,
	microLabSpecSchema,
	validateMicroLabSpec,
	type MicroLabSpec,
} from "../../core/micro-lab.ts";

export interface MicroLabToolDetails {
	kind: "micro_lab";
	spec: MicroLabSpec;
}

export function microLabTool(): AgentTool<typeof microLabSpecSchema, MicroLabToolDetails | { tool: string; problems: string[] }> {
	const rawTool: AgentTool<typeof microLabSpecSchema, MicroLabToolDetails | { tool: string; problems: string[] }> = {
		name: "micro_lab",
		label: "micro_lab",
		description:
			"Author an interactive Predict → Observe → Explain Micro-Lab (微仿真预测实验室) where the learner first sketches a curve prediction on labeled axes, runs the deterministic mathematical simulation to inspect intuition gaps, and manipulates live parameter sliders before reading the causal explanation. " +
			"The model.expression is evaluated across x ∈ [axes.xMin, axes.xMax] using a safe zero-eval math parser supporting variables x and every parameter id, constants pi/e, operators + - * / ^ ? :, and functions min, max, abs, exp, log, ln, log10, sqrt, sin, cos, tanh, pow, clamp, step, smoothstep, logistic.",
		parameters: microLabSpecSchema,
		execute: async (_toolCallId, input) => {
			const validation = validateMicroLabSpec(input);
			if (!validation.ok) {
				return invalidInputResult("micro_lab", validation.problems);
			}
			const spec = input as MicroLabSpec;
			const defaults = defaultParameterValues(spec);
			const sampled = evaluateMicroLabSeries(spec, defaults, 120);
			if (sampled.length < 2 || sampled.some((pt) => !Number.isFinite(pt.x) || !Number.isFinite(pt.y))) {
				return invalidInputResult("micro_lab", [
					"model.expression failed to produce finite curve points across [axes.xMin, axes.xMax] at default parameter values.",
				]);
			}

			const details: MicroLabToolDetails = {
				kind: "micro_lab",
				spec,
			};
			const text = `Presented Micro-Lab "${spec.title}" (${spec.id}) with ${spec.parameters.length} interactive parameter(s) across x ∈ [${spec.axes.xMin}, ${spec.axes.xMax}].`;
			return toToolResult({ text, details }) as ReturnType<typeof toToolResult> & {
				details: MicroLabToolDetails;
			};
		},
	};

	return withArgumentHeal(rawTool) as AgentTool<
		typeof microLabSpecSchema,
		MicroLabToolDetails | { tool: string; problems: string[] }
	>;
}
