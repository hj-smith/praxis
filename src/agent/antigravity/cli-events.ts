import type { Usage } from "@earendil-works/pi-ai";

export type AntigravityUsageField = "input" | "output" | "cacheRead" | "cacheWrite";
export type AntigravityUsage = Partial<Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite" | "totalTokens">> & {
	missingFields?: AntigravityUsageField[];
};
export type AntigravityEvent =
	| { type: "start"; conversationId?: string }
	| { type: "text"; text: string }
	| { type: "result"; ok: boolean; response: string; error: string; usage: AntigravityUsage; conversationId?: string }
	| { type: "malformed"; line: string; error: string };

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function string(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function tokens(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function parseAntigravityLine(line: string): AntigravityEvent | null {
	if (!line.trim()) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch (error) {
		return {
			type: "malformed",
			line,
			error: error instanceof Error ? error.message : String(error),
		};
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { type: "malformed", line, error: "Expected JSON object" };
	}
	const envelope = parsed as Record<string, unknown>;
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
	const rawUsage = record(result.usage);
	const parsedFields: Array<[AntigravityUsageField, number | undefined]> = [
		["input", tokens(rawUsage.input_tokens)],
		["output", tokens(rawUsage.output_tokens)],
		["cacheRead", tokens(rawUsage.cache_read_tokens)],
		["cacheWrite", tokens(rawUsage.cache_write_tokens)],
	];
	const usage: AntigravityUsage = {};
	const missingFields: AntigravityUsageField[] = [];
	let total = 0;
	let anyPresent = false;
	for (const [field, value] of parsedFields) {
		if (value === undefined) {
			missingFields.push(field);
		} else {
			usage[field] = value;
			total += value;
			anyPresent = true;
		}
	}
	if (anyPresent) usage.totalTokens = total;
	if (missingFields.length > 0) usage.missingFields = missingFields;
	const conversationId = string(result.conversation_id) || string(envelope.conversation_id);
	return {
		type: "result",
		ok: result.status === "SUCCESS" && (Boolean(response) || !Array.isArray(result.denied_actions) || result.denied_actions.length === 0),
		response,
		error: string(result.error),
		usage,
		...(conversationId ? { conversationId } : {}),
	};
}
