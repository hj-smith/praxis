import type { AgentTool } from "@earendil-works/pi-agent-core";
import { invalidInputResult, toToolResult } from "../tool-execute.ts";
import { withArgumentHeal } from "./heal.ts";
import {
	illustrateInputSchema,
	type IllustrateInput,
	type IllustrateItem,
	type IllustrateToolDetails,
} from "../../core/visual-blocks.ts";

export type RunIllustrate = (input: IllustrateInput) => Promise<IllustrateItem[]>;

export function createIllustrateTool(
	runIllustrate: RunIllustrate,
): AgentTool<typeof illustrateInputSchema, IllustrateToolDetails> {
	const rawTool: AgentTool<typeof illustrateInputSchema, IllustrateToolDetails> = {
		name: "illustrate",
		label: "illustrate",
		description:
			"Generate a bespoke educational scientific illustration via Magpie (default codex/gpt-image-2 with automatic fallback) or search verified open-license scientific figures from Wikimedia Commons. " +
			"Use mode: 'generate' for custom visual diagrams/apparatus/spatial setups on a clean white background, and mode: 'search' with concise English scientific keywords for canonical real-world reference figures.",
		parameters: illustrateInputSchema,
		execute: async (_toolCallId, input) => {
			const problems: string[] = [];
			const promptOrQuery = typeof input.promptOrQuery === "string" ? input.promptOrQuery.trim() : "";
			const caption = typeof input.caption === "string" ? input.caption.trim() : "";
			if (input.mode !== "generate" && input.mode !== "search") {
				problems.push("mode must be 'generate' or 'search'.");
			}
			if (promptOrQuery.length < 3) {
				problems.push("promptOrQuery must be at least 3 non-whitespace characters.");
			}
			if (caption.length < 2) {
				problems.push("caption must be at least 2 non-whitespace characters.");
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
					? `No scientific figures matched "${promptOrQuery}". Consider retrying with broader English keywords or mode: "generate".`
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

	return withArgumentHeal(rawTool) as AgentTool<typeof illustrateInputSchema, IllustrateToolDetails>;
}
