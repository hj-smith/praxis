import type { AssistantMessage } from "@earendil-works/pi-ai";
import { estimateTokens } from "./compaction.ts";
import { asAgentMessages, toLlmMessages, type LhMessage } from "./native-messages.ts";

/** Latest completed conversation measurement, never a request-size estimate.
 * Ordered compaction markers invalidate every earlier reading. Live callers
 * must exclude assistant slots that have not received message_end.
 * Reasoning is already inside output; totalTokens is deliberately not used.
 */
export function measuredContextTokens(
	messages: readonly LhMessage[],
	incompleteIds: ReadonlySet<string> = new Set(),
): number | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (message.role === "custom" && message.customType === "compaction") return null;
		if (message.role !== "assistant" || incompleteIds.has(message.id)) continue;
		const assistant = message as AssistantMessage;
		if (!["stop", "length", "toolUse"].includes(assistant.stopReason)) continue;
		const usage = assistant.usage;
		if (!usage) continue;
		const buckets = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite];
		if (buckets.some((value) => !Number.isFinite(value) || value < 0)) continue;
		const tokens = buckets.reduce((sum, value) => sum + value, 0);
		if (tokens > 0) return tokens;
	}
	return null;
}

/** Fallback projected token estimate when completed turns lack provider-reported
 *  usage (e.g. older Antigravity toolUse records or while background settle is
 *  in flight). Respects the latest compaction cut via toLlmMessages. */
export function estimatedContextTokens(
	messages: readonly LhMessage[],
	incompleteIds: ReadonlySet<string> = new Set(),
): number | null {
	let hasCompletedAssistant = false;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (message.role !== "assistant" || incompleteIds.has(message.id)) continue;
		const assistant = message as AssistantMessage;
		if (["stop", "length", "toolUse"].includes(assistant.stopReason)) {
			hasCompletedAssistant = true;
			break;
		}
	}
	if (!hasCompletedAssistant) return null;
	const tokens = estimateTokens(toLlmMessages(asAgentMessages(messages)));
	return tokens > 0 ? tokens : null;
}
