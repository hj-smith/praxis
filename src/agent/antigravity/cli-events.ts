import type { Usage } from "@earendil-works/pi-ai";

export type AntigravityUsage = Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite" | "totalTokens">;
export type AntigravityEvent =
	| { type: "start"; conversationId?: string }
	| { type: "text"; text: string }
	| { type: "result"; ok: boolean; response: string; error: string; usage: AntigravityUsage; conversationId?: string };

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function string(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function tokens(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function parseAntigravityLine(line: string): AntigravityEvent | null {
	let envelope: Record<string, unknown>;
	try { envelope = record(JSON.parse(line)); }
	catch { return null; }
	if (envelope.event === "init") {
		const conversationId = string(envelope.conversation_id);
		return conversationId ? { type: "start", conversationId } : { type: "start" };
	}
	if (envelope.event === "step_update") {
		const step = record(envelope.step_update);
		const text = string(step.text_delta);
		return step.step_type === "agent_response" && text ? { type: "text", text } : null;
	}
	if (envelope.event !== "result") return null;
	const result = record(envelope.result);
	const response = string(result.response);
	const usage = record(result.usage);
	const input = tokens(usage.input_tokens), output = tokens(usage.output_tokens);
	const cacheRead = tokens(usage.cache_read_tokens), cacheWrite = tokens(usage.cache_write_tokens);
	const conversationId = string(result.conversation_id) || string(envelope.conversation_id);
	return {
		type: "result",
		ok: result.status === "SUCCESS" && (Boolean(response) || !Array.isArray(result.denied_actions) || result.denied_actions.length === 0),
		response,
		error: string(result.error),
		usage: { input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite },
		...(conversationId ? { conversationId } : {}),
	};
}
