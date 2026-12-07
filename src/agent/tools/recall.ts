import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { RecallResult } from "../../core/recall.ts";

export type RecallSearch = (query: string, limit?: number, deep?: boolean) => Promise<RecallResult[]>;

export const recallInputSchema = Type.Object({
	query: Type.String({ description: "The topic, question, or prerequisite to find in the learner's saved knowledge and files." }),
	limit: Type.Optional(Type.Integer({ description: "Maximum results to return; defaults to 6." })),
	deep: Type.Optional(Type.Boolean({ description: "Judge evidence with the cheap model; slower, useful for specific source questions." })),
});

export function createRecallTool(search: RecallSearch): AgentTool<typeof recallInputSchema, { recallResults: RecallResult[] }> {
	return {
		name: "recall",
		label: "recall",
		description: "Retrieve the learner's earlier propositions, lessons, and source passages, with locations and reasons for relevance. " +
			"Source passages come from imported files; teach from them, and briefly point out any claim that conflicts with domain principles or omits a needed condition. " +
			"Use deep:true for specific questions about source content or when initial results miss the point; " +
			"it checks evidence more precisely but adds a few seconds. Ordinary retrieval never calls a dialogue model.",
		parameters: recallInputSchema,
		execute: async (_toolCallId, { query, limit = 6, deep = false }) => {
			const found = deep ? await search(query, limit, true) : await search(query, limit);
			const results = found.slice(0, limit).map((result) => ({
				...result,
				snippet: result.snippet.slice(0, 1200),
			}));
			return {
				content: [{ type: "text", text: JSON.stringify(results) }],
				details: { recallResults: results },
			};
		},
	};
}
