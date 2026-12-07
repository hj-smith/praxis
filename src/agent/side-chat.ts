/**
 * The SIDE-QUESTION model call: #487's tool-less streamed generation,
 * using the session's conversation model. No agent loop, no tools, and no
 * Claude Code session identity — a Claude Code call without a session id
 * never retains or reuses the lesson's live CLI process
 * (docs/claude-code.md "Questions, reuse, and cancellation"). Every other
 * provider gets the chat id: pi-ai only adds OpenCode's required
 * `x-opencode-session` routing header when the request carries a session
 * id, so omitting it fails OpenCode Go side questions with 400
 * MissingSessionID before any token is used.
 *
 * Instructions: the side-chat base, then the curated shared appendix the
 * practice agent also composes (voice, accuracy, formatting — one law
 * across every learner-facing agent; the LaTeX/markdown contract matters
 * because answers render through the same markdown pipeline). Shared
 * fragments honor the learner's enabled overrides, by the same key the
 * other agents use. A final side-only style fragment keeps replies brief
 * after the shared appendix; neither side-specific fragment is editable.
 */

import path from "node:path";
import { normalizeContext, type AssistantMessage, type Message, type SimpleStreamOptions, type Usage } from "@earendil-works/pi-ai";
import { isExternalCliProvider } from "../core/contracts/external-cli.ts";
import { PATHS } from "../../config.ts";
import type { SideModelTurn } from "../core/side-chat.ts";
import type { PiEngine } from "./models.ts";
import { readOptionalPrompt, readPromptOverride } from "./prompt-segments.ts";

const PROMPTS_DIR = path.join(PATHS.root, "src", "agent", "prompts");
const SIDE_BASE = path.join(PROMPTS_DIR, "side-chat", "00-base.md");
const SIDE_STYLE = path.join(PROMPTS_DIR, "side-chat", "90-style.md");
/** The shared appendix, in composition order (keys = override paths). */
const SIDE_SHARED_FRAGMENTS = ["shared/10-voice.md", "shared/15-accuracy.md", "shared/40-formatting.md"];

function readSource(file: string): string {
	return readOptionalPrompt(file) ?? "";
}

/** The side model's system prompt, composed fresh per call (an override
 *  switched on between questions lands on the next one). */
export function composeSideChatInstructions(switches: Record<string, boolean> = {}): string {
	const segments = [readSource(SIDE_BASE)];
	for (const key of SIDE_SHARED_FRAGMENTS) {
		const override = switches[key] === true ? readPromptOverride(key) : null;
		segments.push(override ?? readSource(path.join(PROMPTS_DIR, ...key.split("/"))));
	}
	segments.push(readSource(SIDE_STYLE));
	return segments
		.map((s) => s.trim())
		.filter(Boolean)
		.join("\n\n---\n\n");
}

export interface SideAnswerResult {
	/** The answer text (partial when stopped or failed). */
	text: string;
	/** Present when the provider reported usage (also on failures). */
	usage?: Usage;
	/** How the call ended. */
	outcome: "done" | "aborted" | "error";
	/** The provider's failure text (outcome "error"). */
	errorMessage?: string;
}

function textOf(message: AssistantMessage): string {
	return message.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map((c) => c.text)
		.join("");
}

/**
 * Stream one side answer. `onText` receives the FULL text so far on every
 * text delta (replace, never append — the same slot discipline as the
 * turn stream). Never throws for provider failures or aborts: the outcome
 * says how it ended and `text` keeps whatever arrived.
 */
export async function streamSideAnswer(opts: {
	engine: PiEngine;
	instructions: string;
	turns: readonly SideModelTurn[];
	signal?: AbortSignal;
	onText?: (text: string) => void;
	/** Chat identity for provider session routing. */
	chatId?: string;
	/** Side-thread identity for isolated CLI session continuation. */
	threadId?: string;
	runId?: string;
}): Promise<SideAnswerResult> {
	const now = Date.now();
	const messages: Message[] = opts.turns.map((turn) =>
		turn.role === "user"
			? { role: "user", content: turn.text, timestamp: now }
			: ({
					role: "assistant",
					content: [{ type: "text", text: turn.text }],
					api: opts.engine.model.api,
					provider: opts.engine.model.provider,
					model: opts.engine.model.id,
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "stop",
					timestamp: now,
				} as AssistantMessage),
	);
	let text = "";
	// OpenCode Go rejects requests without `x-opencode-session`; pi-ai derives
	// it from this option. External CLIs use a side-thread-scoped session ID so
	// clarification threads resume incrementally without sharing the main lesson's CLI process.
	const sessionId = opts.chatId
		? isExternalCliProvider(opts.engine.model.provider)
			? (opts.threadId ? `${opts.chatId}:side:${opts.threadId}` : undefined)
			: opts.chatId
		: undefined;
	try {
		const options: SimpleStreamOptions = {
			signal: opts.signal,
			reasoning: opts.engine.level === "off" ? undefined : opts.engine.level,
			...(sessionId ? { sessionId } : {}),
		};
		const stream = opts.engine.streamFn(opts.engine.model, normalizeContext({ systemPrompt: opts.instructions, messages, tools: [] }), options);
		for await (const event of stream) {
			if (event.type === "text_delta" || event.type === "text_end") {
				const next = textOf(event.partial);
				if (next !== text) {
					text = next;
					opts.onText?.(text);
				}
			} else if (event.type === "done") {
				return { text: textOf(event.message) || text, usage: event.message.usage, outcome: "done" };
			} else if (event.type === "error") {
				const partial = textOf(event.error) || text;
				if (event.reason === "aborted") return { text: partial, usage: event.error.usage, outcome: "aborted" };
				return { text: partial, usage: event.error.usage, outcome: "error", errorMessage: event.error.errorMessage ?? "The model call failed." };
			}
		}
		return { text, outcome: "error", errorMessage: "The model stream ended without a result." };
	} catch (err) {
		if (opts.signal?.aborted) return { text, outcome: "aborted" };
		return { text, outcome: "error", errorMessage: err instanceof Error ? err.message : String(err) };
	}
}
