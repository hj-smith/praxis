import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type StreamFunction,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { externalCliEnv } from "../../core/auth-env.ts";
import {
	getCliSessionStore,
	hashCliConfig,
	hashConversationMessages,
	matchCliSession,
	type CliSessionStore,
} from "../cli-sessions.ts";
import { toClaudeInput } from "../claude-code/transcript.ts";
import { BRIDGE_SERVER_NAME, createToolBridge, type PendingToolCall, type ToolBridge } from "../claude-code/tool-bridge.ts";
import { parseAntigravityLine, type AntigravityUsage } from "./cli-events.ts";
import { getAntigravityBinary, needsAntigravityLogin } from "./installation.ts";
import { stopProcessTree } from "./process-tree.ts";
import { antigravityModelArg } from "./provider.ts";
import {
	ANTIGRAVITY_INPUT_BUDGET,
	ANTIGRAVITY_INPUT_TOO_LONG,
	ANTIGRAVITY_REBUILD_TARGET,
	antigravityDeltaPrompt,
	fitAntigravityPrompt,
	formatAntigravityConversation,
	isAntigravitySessionLostError,
	logAntigravityInput,
} from "./input.ts";

const ABORTED = "Request was aborted";
const FAILED = "Antigravity CLI failed to complete the request.";
const SIGN_IN = "Antigravity CLI is not signed in. Run agy in a terminal to sign in.";
const HELD_TOOL_TIMEOUT = 10 * 60_000;
const EXIT_TIMEOUT = 5_000;

class Turn {
	readonly stream: AssistantMessageEventStream = createAssistantMessageEventStream();
	private readonly message: AssistantMessage;
	private started = false;
	private textIndex = -1;
	private ended = false;
	emittedOutput = false;

	constructor(model: Model<Api>) {
		this.message = {
			role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
			timestamp: Date.now(), stopReason: "pending",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};
	}

	getMessage(): AssistantMessage {
		return this.message;
	}

	start(): void {
		if (this.started) return;
		this.started = true;
		this.stream.push({ type: "start", partial: this.message });
	}

	text(delta: string): void {
		if (!delta || this.ended) return;
		this.emittedOutput = true;
		this.start();
		if (this.textIndex < 0) {
			this.textIndex = this.message.content.push({ type: "text", text: "" }) - 1;
			this.stream.push({ type: "text_start", contentIndex: this.textIndex, partial: this.message });
		}
		const block = this.message.content[this.textIndex];
		if (block?.type !== "text") return;
		block.text += delta;
		this.stream.push({ type: "text_delta", contentIndex: this.textIndex, delta, partial: this.message });
	}

	private endText(): void {
		const block = this.message.content[this.textIndex];
		if (block?.type === "text") {
			this.stream.push({ type: "text_end", contentIndex: this.textIndex, content: block.text, partial: this.message });
		}
	}

	toolCalls(calls: PendingToolCall[]): void {
		this.emittedOutput = true;
		this.start();
		this.endText();
		for (const call of calls) {
			const toolCall = { type: "toolCall" as const, ...call };
			const contentIndex = this.message.content.push(toolCall) - 1;
			this.stream.push({ type: "toolcall_start", contentIndex, partial: this.message });
			this.stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: this.message });
		}
		this.done("toolUse");
	}

	finish(response: string, usage: AntigravityUsage): void {
		this.start();
		const block = this.message.content[this.textIndex];
		const streamed = block?.type === "text" ? block.text : "";
		if (response.startsWith(streamed)) this.text(response.slice(streamed.length));
		this.endText();
		Object.assign(this.message.usage, usage);
		this.done("stop");
	}

	fail(detail: string, reason: "error" | "aborted" = "error"): void {
		if (this.ended) return;
		this.ended = true;
		this.message.stopReason = reason;
		this.message.errorMessage = detail;
		this.stream.push({ type: "error", reason, error: this.message });
		this.stream.end();
	}

	private done(reason: "stop" | "toolUse"): void {
		this.ended = true;
		this.message.stopReason = reason;
		this.stream.push({ type: "done", reason, message: this.message });
		this.stream.end();
	}
}

type RunAntigravity = (args: string[], cwd: string) => ChildProcessWithoutNullStreams | null;

const runAntigravity: RunAntigravity = (args, cwd) => {
	const binary = getAntigravityBinary();
	if (!binary) return null;
	return spawn(binary, args, {
		cwd, env: externalCliEnv(), windowsHide: true, detached: process.platform !== "win32", stdio: "pipe",
	});
};

type Input = ReturnType<typeof toClaudeInput>;

type Held = {
	calls: PendingToolCall[];
	sessionId: string | undefined;
	model: string;
	attach(turn: Turn, messages: readonly Message[], results: ToolResultMessage[], signal: AbortSignal | undefined): void;
};

type StartParams = {
	turn: Turn;
	model: string;
	input: Input;
	messages: readonly Message[];
	prompt: string;
	configHash: string;
	resumeSessionId?: string;
	purpose: string;
	options?: SimpleStreamOptions;
};

export function createAntigravityStream(
	run: RunAntigravity = runAntigravity,
	sessionStore?: CliSessionStore,
): StreamFunction<Api, SimpleStreamOptions> {
	const waiting = new Map<string, Held>();
	const store = () => sessionStore ?? getCliSessionStore();

	async function start(params: StartParams): Promise<void> {
		const { model, input, prompt, configHash, resumeSessionId, purpose, options } = params;
		const cwd = await mkdtemp(join(tmpdir(), "praxis-agy-"));
		let bridge: ToolBridge | undefined;
		let child: ChildProcessWithoutNullStreams | null = null;
		let turn: Turn | undefined = params.turn;
		let latestMessages: readonly Message[] = params.messages;
		let held: Held | undefined;
		let idleTimer: NodeJS.Timeout | undefined;
		let exitTimer: NodeJS.Timeout | undefined;
		let closing = false;
		let signal: AbortSignal | undefined;
		let closed: Promise<void> | undefined;
		let result: Extract<ReturnType<typeof parseAntigravityLine>, { type: "result" }> | undefined;
		let conversationId = resumeSessionId ?? "";
		let stderr = "";

		const releaseHeld = () => {
			if (held) waiting.delete(held.calls[0]!.id);
			held = undefined;
			clearTimeout(idleTimer);
		};
		const cleanup = async (kill: boolean) => {
			if (closing) return;
			closing = true;
			releaseHeld();
			clearTimeout(exitTimer);
			signal?.removeEventListener("abort", abort);
			if (kill && child) await stopProcessTree(child);
			try { await bridge?.close(); }
			finally {
				await closed;
				await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
			}
		};
		const dispose = (kill: boolean) => {
			void cleanup(kill).catch(error => console.error("Antigravity CLI cleanup failed", error instanceof Error ? error.message : error));
		};
		const abort = () => {
			turn?.fail(ABORTED, "aborted");
			dispose(true);
		};
		const setSignal = (next: AbortSignal | undefined) => {
			signal?.removeEventListener("abort", abort);
			signal = next;
			signal?.addEventListener("abort", abort, { once: true });
			if (signal?.aborted) abort();
		};
		const publishCalls = () => {
			const calls = bridge?.getPendingToolCalls() ?? [];
			if (!calls.length || !turn || closing) return;
			held = {
				calls, sessionId: options?.sessionId, model,
				attach: (next, messages, results, nextSignal) => {
					releaseHeld();
					turn = next;
					latestMessages = messages;
					setSignal(nextSignal);
					if (closing) return;
					for (const call of calls) {
						bridge?.resolveToolCall(call, results.find((item) => item.toolCallId === call.id)!);
					}
					publishCalls();
				},
			};
			waiting.set(calls[0]!.id, held);
			idleTimer = setTimeout(() => dispose(true), HELD_TOOL_TIMEOUT);
			idleTimer.unref();
			turn.toolCalls(calls);
			turn = undefined;
		};

		try {
			if (options?.signal?.aborted) { abort(); return; }
			bridge = await createToolBridge(input.tools, {
				onCall: publishCalls,
				onError: () => { turn?.fail(FAILED); dispose(true); },
			}, "antigravity");
			const agents = join(cwd, ".agents");
			const settings = join(cwd, "settings.json");
			await mkdir(agents);
			await Promise.all([
				writeFile(join(agents, "mcp_config.json"), bridge.mcpConfig, { mode: 0o600 }),
				writeFile(settings, JSON.stringify({ permissions: { allow: [`mcp(${BRIDGE_SERVER_NAME}/*)`] } }), { mode: 0o600 }),
			]);
			if (options?.signal?.aborted) { abort(); return; }

			// The CLI's print-mode stdin protocol avoids Windows' argv limit.
			const cliArgs = [
				"-p", "",
				...(resumeSessionId ? ["--resume", resumeSessionId] : []),
				"--input-format", "stream-json", "--output-format", "stream-json",
				"--model", model, "--settings", settings, "--disable-slash-commands", "--print-timeout", "30m",
			];
			child = run(cliArgs, cwd);
			if (!child) {
				turn.fail("Antigravity CLI not found. Install the standalone Antigravity CLI.");
				dispose(false);
				return;
			}
			closed = new Promise<void>((resolve) => child!.once("close", resolve));
			child.once("error", error => { turn?.fail(error.message); dispose(true); });
			child.stdin.on("error", () => { /* The process exit supplies the failure. */ });
			child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
			const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
			lines.on("line", (line) => {
				const event = parseAntigravityLine(line);
				if (!event || closing || result) return;
				if (event.type === "start") {
					if (event.conversationId) conversationId = event.conversationId;
					turn?.start();
				}
				if (event.type === "text") turn?.text(event.text);
				if (event.type === "result") {
					if (event.conversationId) conversationId = event.conversationId;
					result = event;
					exitTimer = setTimeout(() => {
						turn?.fail(FAILED);
						dispose(true);
					}, EXIT_TIMEOUT);
					exitTimer.unref();
				}
			});
			child.once("close", (code) => {
				if (closing) return;
				if (code === 0 && result?.ok) {
					const activeTurn = turn;
					activeTurn?.finish(result.response, result.usage);
					if (activeTurn && options?.sessionId && conversationId) {
						store().set({
							provider: "antigravity",
							key: options.sessionId,
							cliSessionId: conversationId,
							model,
							configHash,
							messageHashes: hashConversationMessages([...latestMessages, activeTurn.getMessage()]),
							updatedAt: Date.now(),
						});
					}
					dispose(false);
					return;
				}
				const combinedError = `${result?.error ?? ""}\n${stderr}`;
				const loginRequired = needsAntigravityLogin(combinedError);
				// If a resumed CLI session disappeared (restart/expiry/purge) before
				// any output reached the user, drop the stale cursor and rebuild a
				// fresh CLI session transparently with the same model.
				if (resumeSessionId && options?.sessionId && turn && !turn.emittedOutput && !loginRequired && !options.signal?.aborted) {
					console.warn(`[antigravity] resume ${resumeSessionId} failed (${isAntigravitySessionLostError(combinedError) ? "session lost" : "exit " + code}), rebuilding fresh session`);
					store().delete("antigravity", options.sessionId);
					const rebuilt = fitAntigravityPrompt(input.systemPrompt, latestMessages, ANTIGRAVITY_REBUILD_TARGET);
					const rebuiltBytes = logAntigravityInput(`${purpose}:rebuild`, model, rebuilt.prompt);
					const activeTurn = turn;
					turn = undefined;
					dispose(false);
					if (rebuiltBytes > ANTIGRAVITY_INPUT_BUDGET) {
						activeTurn.fail(ANTIGRAVITY_INPUT_TOO_LONG);
					} else {
						void start({
							turn: activeTurn,
							model,
							input,
							messages: latestMessages,
							prompt: rebuilt.prompt,
							configHash,
							purpose,
							options,
						}).catch(error => activeTurn.fail(error instanceof Error ? error.message : String(error)));
					}
					return;
				}
				if (resumeSessionId && options?.sessionId && isAntigravitySessionLostError(combinedError)) {
					store().delete("antigravity", options.sessionId);
				}
				turn?.fail(loginRequired ? SIGN_IN : (result?.error || stderr.trim() || FAILED));
				dispose(false);
			});
			setSignal(options?.signal);
			if (!closing) child.stdin.end(JSON.stringify({ event: "user", message: { content: prompt } }) + "\n");
		} catch (error) {
			turn?.fail(options?.signal?.aborted ? ABORTED : error instanceof Error ? error.message : String(error), options?.signal?.aborted ? "aborted" : "error");
			dispose(true);
		}
	}

	return (model, context, options) => {
		const turn = new Turn(model);
		const modelArg = antigravityModelArg(model.id, options?.reasoning);
		const lastAssistant = context.messages.findLastIndex((message) => message.role === "assistant");
		const assistant = context.messages[lastAssistant];
		const ids = assistant?.role === "assistant"
			? assistant.content.flatMap((block) => block.type === "toolCall" ? [block.id] : [])
			: [];
		const held = ids[0] ? waiting.get(ids[0]) : undefined;
		const tail = context.messages.slice(lastAssistant + 1);
		const results = tail.filter((item) => item.role === "toolResult");
		if (options?.signal?.aborted) {
			turn.fail(ABORTED, "aborted");
		} else if (held && held.sessionId === options?.sessionId && held.model === modelArg
			&& tail.length === results.length && isDeepStrictEqual(ids, held.calls.map(({ id }) => id))
			&& isDeepStrictEqual(results.map(({ toolCallId }) => toolCallId).sort(), [...ids].sort())) {
			held.attach(turn, context.messages, results, options?.signal);
		} else {
			const input = toClaudeInput(context.messages);
			const purpose = typeof options?.metadata?.praxisPurpose === "string" ? options.metadata.praxisPurpose : "model-call";
			const configHash = hashCliConfig({ model: modelArg, systemPrompt: input.systemPrompt, tools: input.tools });
			const messageHashes = hashConversationMessages(context.messages);
			const matched = matchCliSession(store(), "antigravity", options?.sessionId, modelArg, configHash, messageHashes);

			let prompt: string;
			let resumeSessionId: string | undefined;
			if (matched) {
				const nonSystem = context.messages.filter((message) => message.role !== "system");
				const delta = nonSystem.slice(matched.syncedCount);
				const deltaPrompt = antigravityDeltaPrompt(formatAntigravityConversation(delta));
				if (Buffer.byteLength(deltaPrompt, "utf8") <= ANTIGRAVITY_INPUT_BUDGET) {
					prompt = deltaPrompt;
					resumeSessionId = matched.cliSessionId;
				} else {
					prompt = fitAntigravityPrompt(input.systemPrompt, context.messages).prompt;
				}
			} else {
				prompt = fitAntigravityPrompt(input.systemPrompt, context.messages).prompt;
			}

			const bytes = logAntigravityInput(resumeSessionId ? `${purpose}:resume` : purpose, modelArg, prompt);
			if (bytes > ANTIGRAVITY_INPUT_BUDGET) {
				turn.fail(ANTIGRAVITY_INPUT_TOO_LONG);
			} else {
				void start({
					turn,
					model: modelArg,
					input,
					messages: context.messages,
					prompt,
					configHash,
					resumeSessionId,
					purpose,
					options,
				}).catch(error => turn.fail(error instanceof Error ? error.message : String(error)));
			}
		}
		return turn.stream;
	};
}

export const streamAntigravity = createAntigravityStream();
