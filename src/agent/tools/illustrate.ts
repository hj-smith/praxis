import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { invalidInputResult, toToolResult } from "../tool-execute.ts";
import { withArgumentHeal } from "./heal.ts";
import {
	illustrateInputSchema,
	type IllustrateInput,
	type IllustrateItem,
	type IllustrateToolDetails,
} from "../../core/visual-blocks.ts";

export type RunIllustrate = ((input: IllustrateInput) => Promise<IllustrateItem[]>) & {
	planned?: (nodeId: string) => IllustrateItem | undefined;
	readyNodes?: string[];
};

// The public POST schema still requires a prompt and caption. Only a
// session-bound teacher can look up a planned figure by node id.
const toolSchema = Type.Object({
	...illustrateInputSchema.properties,
	mode: Type.Union([Type.Literal("generate"), Type.Literal("search"), Type.Literal("planned")]),
	nodeId: Type.Optional(Type.String({ description: "For planned only: exact plan_init node id." })),
	promptOrQuery: Type.Optional(illustrateInputSchema.properties.promptOrQuery),
	caption: Type.Optional(illustrateInputSchema.properties.caption),
});

export function createIllustrateTool(
	runIllustrate: RunIllustrate,
): AgentTool<typeof toolSchema, IllustrateToolDetails> {
	const rawTool: AgentTool<typeof toolSchema, IllustrateToolDetails> = {
		name: "illustrate",
		label: "illustrate",
		description:
			"Generate a bespoke educational scientific illustration using the configured or auto-discovered image generation model, or search open-license scientific figures across encyclopedias and open-access publications. " +
			"Use mode 'planned' with nodeId only for a plan_init visual. This is a cache lookup. Never regenerate a planned figure. " +
			"Other modes require promptOrQuery and caption: 'generate' for custom spatial setups, 'search' with English scientific keywords for references." +
			(runIllustrate.readyNodes?.length ? " Ready planned nodeIds: " + runIllustrate.readyNodes.join(", ") : ""),
		parameters: toolSchema,
		execute: async (_toolCallId, input) => {
			if (input.mode === "planned") {
				const item = runIllustrate.planned?.(input.nodeId?.trim() ?? "");
				return {
					content: [{ type: "text", text: item ? `Presented "${item.caption}" (${item.imageUrl}).`
						: "Planned figure unavailable. Continue now without polling or generating a replacement." }],
					details: { kind: "illustrate", items: item ? [item] : [] },
				};
			}
			const problems: string[] = [];
			const promptOrQuery = typeof input.promptOrQuery === "string" ? input.promptOrQuery.trim() : "";
			const caption = typeof input.caption === "string" ? input.caption.trim() : "";
			if (input.mode !== "generate" && input.mode !== "search") {
				problems.push("mode must be 'generate' or 'search'.");
			}
			if (!promptOrQuery) {
				problems.push("promptOrQuery is required.");
			}
			if (!caption) {
				problems.push("caption is required.");
			}
			if (problems.length > 0) {
				return invalidInputResult("illustrate", problems) as unknown as ReturnType<typeof toToolResult> & {
					details: IllustrateToolDetails;
				};
			}

			const normalized: IllustrateInput = {
				mode: input.mode,
				promptOrQuery,
				caption,
				...(input.model ? { model: input.model } : {}),
			};

			const items = await runIllustrate(normalized);
			const details: IllustrateToolDetails = {
				kind: "illustrate",
				items,
			};
			const text =
				items.length === 0
					? normalized.mode === "generate" ? "No figure available. Continue without retrying." : `No scientific figures matched "${promptOrQuery}". Consider broader English keywords.`
					: `Presented ${items.length} illustration(s) (${normalized.mode}): ${items
							.map(
								(item) =>
									`"${item.caption}" [${item.sourceLabel}${item.modelUsed ? ` · ${item.modelUsed}` : ""}] (${item.imageUrl})`,
							)
							.join("; ")}`;

			return toToolResult({ text, details }) as ReturnType<typeof toToolResult> & {
				details: IllustrateToolDetails;
			};
		},
	};

	return withArgumentHeal(rawTool) as AgentTool<typeof toolSchema, IllustrateToolDetails>;
}
