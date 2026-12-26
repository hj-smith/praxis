import type { AssistantMessage } from "@earendil-works/pi-ai";
import { estimateTokens } from "./compaction.ts";
import { ANTIGRAVITY_PROVIDER } from "./contracts/antigravity.ts";
import { asAgentMessages, toLlmMessages, type LhMessage } from "./native-messages.ts";

function validUsageBuckets(assistant: AssistantMessage): { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } | null {
	if (!["stop", "length", "toolUse"].includes(assistant.stopReason)) return null;
	const usage = assistant.usage;
	if (!usage) return null;
	const { input, output, cacheRead, cacheWrite } = usage;
	const buckets = [input, output, cacheRead, cacheWrite];
	if (buckets.some((value) => !Number.isFinite(value) || value < 0)) return null;
	const total = input + output + cacheRead + cacheWrite;
	return total > 0 ? { input, output, cacheRead, cacheWrite, total } : null;
}

/** Latest completed conversation measurement, never a request-size estimate.
 * Ordered compaction markers invalidate every earlier reading. Live callers
 * must exclude assistant slots that have not received message_end.
 * Reasoning is already inside output; totalTokens is deliberately not used.
 *
 * Antigravity CLI (--resume) reports cumulative session-lifetime totals rather
 * than single-call occupancy across resumed turns; when consecutive completed
 * Antigravity turns are monotonically cumulative, take the latest turn's delta.
 */
export function measuredContextTokens(
	messages: readonly LhMessage[],
	incompleteIds: ReadonlySet<string> = new Set(),
): number | null {
	let latestIndex = -1;
	let latest: { provider: string; buckets: NonNullable<ReturnType<typeof validUsageBuckets>> } | null = null;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (message.role === "custom" && message.customType === "compaction") return null;
		if (message.role !== "assistant" || incompleteIds.has(message.id)) continue;
		const assistant = message as AssistantMessage;
		const buckets = validUsageBuckets(assistant);
		if (buckets) {
			latestIndex = i;
			latest = { provider: assistant.provider, buckets };
			break;
		}
	}
	if (!latest) return null;
	if (latest.provider === ANTIGRAVITY_PROVIDER) {
		for (let i = latestIndex - 1; i >= 0; i--) {
			const message = messages[i]!;
			if (message.role === "custom" && message.customType === "compaction") break;
			if (message.role !== "assistant" || incompleteIds.has(message.id)) continue;
			const assistant = message as AssistantMessage;
			if (assistant.provider !== ANTIGRAVITY_PROVIDER) continue;
			const prev = validUsageBuckets(assistant);
			if (!prev) continue;
			const curr = latest.buckets;
			const nonDecreasing =
				curr.input >= prev.input &&
				curr.output >= prev.output &&
				curr.cacheRead >= prev.cacheRead &&
				curr.cacheWrite >= prev.cacheWrite;
			const strictlyCumulative =
				nonDecreasing &&
				curr.output > prev.output &&
				(curr.input > prev.input || curr.cacheRead > prev.cacheRead);
			if (strictlyCumulative) {
				const delta =
					(curr.input - prev.input) +
					(curr.output - prev.output) +
					(curr.cacheRead - prev.cacheRead) +
					(curr.cacheWrite - prev.cacheWrite);
				if (delta > 0) return delta;
			}
			break;
		}
	}
	return latest.buckets.total;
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
