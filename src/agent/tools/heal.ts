/**
 * THE UNIVERSAL ARGUMENT HEAL — the agent-boundary wiring (owner,
 * 2026-10-09 — generalize the 2026-10-04 practice heal).
 *
 * Decode schema-shaped arguments before validation. The browser uses the
 * same pure functions to read the raw arguments saved in old conversations.
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { healEncodedArguments } from "../../core/argument-heal.ts";
import { healQuestionArguments, normalizeQuizChoiceArguments } from "../../core/question-core.ts";

export { healEncodedArguments, normalizeQuizChoiceArguments };

function hasQuizChoiceShape(schema: unknown): boolean {
	if (typeof schema !== "object" || schema === null) return false;
	const props = (schema as { properties?: Record<string, unknown> }).properties;
	return Boolean(props && "options" in props && "correctAnswer" in props);
}

/** Decode first so tool-specific normalization sees the schema's shape. */
export function withArgumentHeal(tool: AgentTool<any>): AgentTool<any> {
	const inner = tool.prepareArguments;
	const isQuizChoice = tool.name === "quiz" || tool.name === "probe" || hasQuizChoiceShape(tool.parameters);
	const decode = isQuizChoice || tool.name === "ask_user_question" ? healQuestionArguments : healEncodedArguments;
	return {
		...tool,
		prepareArguments: (args: unknown) => {
			const decoded = decode(args, tool.parameters);
			const prepared = inner ? inner(decoded) : decoded;
			return isQuizChoice ? normalizeQuizChoiceArguments(prepared) : prepared;
		},
	};
}

/** The registry-wide form (the owner's "standard pattern everywhere"):
 *  wrap every tool in a tool record. Applied at the registry-assembly
 *  points — createProberTools, createTeacherTools, practiceTools,
 *  bareQuestionTools, the subagent sets — so no tool can ship unwrapped. */
export function healToolRecord(tools: Record<string, AgentTool<any>>): Record<string, AgentTool<any>> {
	return Object.fromEntries(Object.entries(tools).map(([name, tool]) => [name, withArgumentHeal(tool)]));
}
