import { Agent } from "@earendil-works/pi-agent-core";
import type { UserMessage } from "@earendil-works/pi-ai";
import { APP_IDENTITY, type PiEngine } from "../agent/models.ts";

interface JsonTurnOptions {
	noAssistant?: string;
	generationFailed?: string;
	requireStop?: boolean;
	signal?: AbortSignal;
}

function parseModelJson(raw: string): unknown {
	const text = raw.trim();
	const candidate = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1]?.trim() ?? text;
	const open = candidate.indexOf("{");
	const close = candidate.lastIndexOf("}");
	const candidates = new Set([text, candidate]);
	if (open >= 0 && close > open) candidates.add(candidate.slice(open, close + 1));

	let cause: unknown;
	for (const json of candidates) {
		try { return JSON.parse(json); }
		catch (error) { cause = error; }
	}
	const reason = cause instanceof Error ? cause.message : String(cause);
	throw new SyntaxError(`Invalid JSON in model reply: ${reason}\nModel reply:\n${raw}`, { cause });
}

/** Run one tool-free turn with the supplied engine and extract its JSON value. */
export async function promptModelJson(
	engine: PiEngine,
	{ noAssistant = "Model returned no assistant message", generationFailed, requireStop = false, signal }: JsonTurnOptions,
	systemPrompt: string,
	userPrompt: UserMessage["content"],
): Promise<unknown> {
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
	signal?.throwIfAborted();
	const abort = () => agent.abort();
	signal?.addEventListener("abort", abort, { once: true });
	try {
		await agent.prompt({ role: "user", timestamp: Date.now(), content: userPrompt });
		signal?.throwIfAborted();
	} finally {
		signal?.removeEventListener("abort", abort);
	}

	const reply = agent.state.messages.findLast((message) => message.role === "assistant");
	if (!reply || reply.role !== "assistant") throw new Error(noAssistant);
	const failed = requireStop ? reply.stopReason !== "stop" : reply.stopReason === "error" || reply.stopReason === "aborted";
	if (failed) {
		const reason = reply.errorMessage || generationFailed || `Model generation stopped: ${reply.stopReason}`;
		const status = requireStop
			? /(?:^|\bHTTP\s+)([45]\d{2})\b|\(([45]\d{2})\):/i.exec(reason)
			: /^(?:HTTP\s+)?([45]\d{2})\b/i.exec(reason);
		throw Object.assign(new Error(reason), { status: Number(status?.[1] ?? status?.[2] ?? 502) });
	}
	return parseModelJson(reply.content.filter((part) => part.type === "text").map((part) => part.text).join(""));
}
