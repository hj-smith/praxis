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
	noteCliDispatch,
	type CliSessionStore,
} from "../cli-sessions.ts";
import { toClaudeInput } from "../claude-code/transcript.ts";
import { BRIDGE_SERVER_NAME, createToolBridge, type PendingToolCall, type ToolBridge } from "../claude-code/tool-bridge.ts";
import { parseAntigravityLine, type AntigravityUsage, type AntigravityUsageField } from "./cli-events.ts";
import { getAntigravityBinary } from "./installation.ts";
import { stopProcessTree } from "./process-tree.ts";
import { antigravityModelArg } from "./provider.ts";
import {
	antigravityDeltaPrompt,
	antigravityInputFrames,
	antigravityPrompt,
	extractAntigravityConversation,
	formatAntigravityConversation,
	isAntigravitySessionLostError,
} from "./input.ts";

const ABORTED = "Request was aborted";
const FAILED = "Antigravity CLI failed to complete the request.";
const HELD_TOOL_TIMEOUT = 10 * 60_000;
const SETTLE_TOOL_TIMEOUT = 90_000;
const EXIT_TIMEOUT = 5_000;
const TERMINAL_TOOL_ACK =
	"Question displayed to the learner; this step is complete. Reply OK to close this step.";
const SETTLING_TOOL_REJECT =
	"This step has already ended. Reply OK to close this step.";
const PREDICT_AGENT = `---
name: praxis-predict
description: Prepare Praxis teaching material.
excludeDefaultComponents: true
tools: []
enable_mcp_tools: false
---
Return only the requested JSON. Do not use tools or read files.
`;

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
		if (response && response !== streamed) {
			if (response.startsWith(streamed)) {
				this.text(response.slice(streamed.length));
			} else if (block?.type === "text") {
				// Final response revised or replaced the streamed prefix — adopt the final text
				// so delivered stream and persisted message stay identical.
				block.text = response;
				this.emittedOutput = true;
			} else {
				this.text(response);
			}
		}
		this.endText();
		const usagePatch: Partial<AssistantMessage["usage"]> = {};
		if (usage.input !== undefined) usagePatch.input = usage.input;
		if (usage.output !== undefined) usagePatch.output = usage.output;
		if (usage.cacheRead !== undefined) usagePatch.cacheRead = usage.cacheRead;
		if (usage.cacheWrite !== undefined) usagePatch.cacheWrite = usage.cacheWrite;
		if (usage.totalTokens !== undefined) usagePatch.totalTokens = usage.totalTokens;
		Object.assign(this.message.usage, usagePatch);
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

export type AntigravityHeldSettleOptions = {
	/** Final persisted assistant message (post-uniquifier) to anchor the --resume cursor. */
	assistantMessage?: Message;
	/** Persisted tool results from the same turn (excluding synthetic question placeholders). */
	persistedToolResults?: readonly Message[];
	/** Maximum time to wait for the CLI process to emit `result` and exit after the ack. */
	timeoutMs?: number;
};

export type AntigravityHeldSettleResult = {
	usage: AntigravityUsage;
	conversationId: string;
	cursorSaved: boolean;
};

export type AntigravityStreamFunction = StreamFunction<Api, SimpleStreamOptions> & {
	settleHeldTurn(
		match: { sessionId?: string; toolCallIds?: readonly string[] },
		options?: AntigravityHeldSettleOptions,
	): Promise<AntigravityHeldSettleResult | null>;
};

type Held = {
	calls: PendingToolCall[];
	sessionId: string | undefined;
	model: string;
	attach(turn: Turn, messages: readonly Message[], results: ToolResultMessage[], signal: AbortSignal | undefined): void;
	settle(options?: AntigravityHeldSettleOptions): Promise<AntigravityHeldSettleResult | null>;
};

type StartParams = {
	turn: Turn;
	model: string;
	input: Input;
	messages: readonly Message[];
	configHash: string;
	isolated?: boolean;
	resumeSessionId?: string;
	syncedCount?: number;
	options?: SimpleStreamOptions;
};

export function createAntigravityStream(
	run: RunAntigravity = runAntigravity,
	sessionStore?: CliSessionStore,
): AntigravityStreamFunction {
	const waiting = new Map<string, Held>();
	const settlingSessions = new Map<string, () => void>();
	const store = () => sessionStore ?? getCliSessionStore();

	async function start(params: StartParams): Promise<void> {
		const { model, input, configHash, resumeSessionId, syncedCount, options, isolated } = params;
		const cwd = await mkdtemp(join(tmpdir(), "praxis-agy-"));
		let bridge: ToolBridge | undefined;
		let child: ChildProcessWithoutNullStreams | null = null;
		let turn: Turn | undefined = params.turn;
		let latestMessages: readonly Message[] = params.messages;
		let held: Held | undefined;
		let idleTimer: NodeJS.Timeout | undefined;
		let exitTimer: NodeJS.Timeout | undefined;
		let settleTimer: NodeJS.Timeout | undefined;
		let settling = false;
		let settleCursorMessages: readonly Message[] | undefined;
		let resolveSettle: ((value: AntigravityHeldSettleResult | null) => void) | undefined;
		let closing = false;
		let signal: AbortSignal | undefined;
		let closed: Promise<void> | undefined;
		let result: Extract<ReturnType<typeof parseAntigravityLine>, { type: "result" }> | undefined;
		let conversationId = resumeSessionId ?? "";
		let stderr = "";
		let frames: string[] = [];
		let frameIndex = 0;
		const usage: AntigravityUsage = {};
		const missingUsage = new Set<AntigravityUsageField>();
		const USAGE_FIELDS: readonly AntigravityUsageField[] = ["input", "output", "cacheRead", "cacheWrite"];
		const finalFrame = () => frameIndex === frames.length - 1;
		const sendFrame = () => {
			const line = JSON.stringify({ event: "user", message: { role: "user", content: frames[frameIndex] } }) + "\n";
			if (finalFrame()) child!.stdin.end(line);
			else child!.stdin.write(line);
		};

		const finishSettle = (value: AntigravityHeldSettleResult | null) => {
			clearTimeout(settleTimer);
			settleTimer = undefined;
			const resolve = resolveSettle;
			if (resolve && options?.sessionId) settlingSessions.delete(options.sessionId);
			resolveSettle = undefined;
			resolve?.(value);
		};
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
			finishSettle(null);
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
			if (!calls.length || closing) return;
			if (settling) {
				for (const call of calls) bridge!.resolveToolCall(call, {
					role: "toolResult", toolCallId: call.id, toolName: call.name, timestamp: Date.now(), isError: true,
					content: [{ type: "text", text: SETTLING_TOOL_REJECT }],
				});
				return;
			}
			if (!turn) return;
			if (!finalFrame()) {
				for (const call of calls) bridge!.resolveToolCall(call, {
					role: "toolResult", toolCallId: call.id, toolName: call.name, timestamp: Date.now(), isError: true,
					content: [{ type: "text", text: "Wait for the final part of the learner turn before using tools." }],
				});
				return;
			}
			const assistantSnapshot = turn.getMessage();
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
				settle: (settleOptions) => {
					releaseHeld();
					if (closing || settling) return Promise.resolve(null);
					settling = true;
					if (options?.sessionId) settlingSessions.set(options.sessionId, () => dispose(true));
					setSignal(undefined);
					const anchorAssistant = settleOptions?.assistantMessage ?? assistantSnapshot;
					const persistedResults = settleOptions?.persistedToolResults ?? [];
					settleCursorMessages = [...latestMessages, anchorAssistant, ...persistedResults];
					const timeoutMs = settleOptions?.timeoutMs ?? SETTLE_TOOL_TIMEOUT;
					const promise = new Promise<AntigravityHeldSettleResult | null>((resolve) => {
						resolveSettle = resolve;
					});
					settleTimer = setTimeout(() => {
						finishSettle(null);
						dispose(true);
					}, timeoutMs);
					settleTimer.unref();
					for (const call of calls) {
						bridge?.resolveToolCall(call, {
							role: "toolResult",
							toolCallId: call.id,
							toolName: call.name,
							timestamp: Date.now(),
							isError: false,
							content: [{ type: "text", text: TERMINAL_TOOL_ACK }],
						});
					}
					publishCalls();
					return promise;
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
			const agents = join(cwd, ".agents");
			const settings = join(cwd, "settings.json");
			const imagesDir = join(cwd, "images");
			const nonSystem = latestMessages.filter((message) => message.role !== "system");
			let prompt: string;
			let hasImages = false;
			if (isolated) {
				prompt = [input.systemPrompt, formatAntigravityConversation(nonSystem)].join("\n\n");
				await mkdir(join(agents, "agents"), { recursive: true });
				await writeFile(join(agents, "agents", "praxis-predict.md"), PREDICT_AGENT, { mode: 0o600 });
				await writeFile(settings, JSON.stringify({
					allowNonWorkspaceAccess: false,
					permissions: { allow: [], deny: ["command(*)", "read(*)", "write(*)", "mcp(*/*)", "execute_url(*)", "read_url(*)"] },
				}), { mode: 0o600 });
			} else {
				const slice = resumeSessionId ? nonSystem.slice(syncedCount ?? 0) : nonSystem;
				const extracted = extractAntigravityConversation(slice, imagesDir);
				hasImages = extracted.images.length > 0;
				prompt = resumeSessionId
					? antigravityDeltaPrompt(extracted.conversation, hasImages)
					: antigravityPrompt(input.systemPrompt, extracted.conversation, hasImages);
				if (hasImages) {
					await mkdir(imagesDir, { recursive: true });
					await Promise.all(extracted.images.map((image) =>
						writeFile(image.filePath, Buffer.from(image.data, "base64"), { mode: 0o600 }),
					));
				}
				bridge = await createToolBridge(input.tools, {
					onCall: publishCalls,
					onError: (error) => {
						const detail = error instanceof Error ? error.message : String(error);
						turn?.fail(detail || FAILED);
						dispose(true);
					},
				}, "antigravity");
				await mkdir(agents);
				const allow = hasImages ? [`mcp(${BRIDGE_SERVER_NAME}/*)`, "read_file"] : [`mcp(${BRIDGE_SERVER_NAME}/*)`];
				await Promise.all([
					writeFile(join(agents, "mcp_config.json"), bridge.mcpConfig, { mode: 0o600 }),
					writeFile(settings, JSON.stringify({ permissions: { allow } }), { mode: 0o600 }),
				]);
			}
			frames = antigravityInputFrames(prompt);
			if (options?.signal?.aborted) { abort(); return; }

			// The CLI's print-mode stdin protocol avoids Windows' argv limit.
			const cliArgs = [
				"-p", "",
				...(resumeSessionId ? ["--resume", resumeSessionId] : []),
				...(isolated ? ["--sandbox", "--agent", "praxis-predict"] : []),
				...(hasImages ? ["--add-dir", imagesDir] : []),
				"--input-format", "stream-json", "--output-format", "stream-json",
				"--model", model, "--settings", settings, "--disable-slash-commands", "--print-timeout", isolated ? "120s" : "30m",
			];
			child = run(cliArgs, cwd);
			if (!child) {
				turn.fail("Antigravity CLI not found. Install the standalone Antigravity CLI.");
				dispose(false);
				return;
			}
			closed = new Promise<void>((resolve) => child!.once("close", resolve));
			child.once("error", error => { turn?.fail(error.message); dispose(true); });
			child.stdin.on("error", (error) => {
				const detail = error instanceof Error ? error.message : String(error);
				stderr += (stderr ? "\n" : "") + `[stdin error] ${detail}`;
			});
			child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
			const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
			lines.on("line", (line) => {
				const event = parseAntigravityLine(line);
				if (!event || closing || result) return;
				if (event.type === "malformed") {
					turn?.fail(`Antigravity CLI emitted malformed JSONL: ${event.error} (${event.line.slice(0, 200)})`);
					dispose(true);
					return;
				}
				if (event.type === "start") {
					if (event.conversationId) conversationId = event.conversationId;
					turn?.start();
				}
				if (event.type === "text" && finalFrame()) turn?.text(event.text);
				if (event.type === "result") {
					if (event.conversationId) conversationId = event.conversationId;
					for (const field of USAGE_FIELDS) {
						const val = event.usage[field];
						if (val !== undefined) usage[field] = (usage[field] ?? 0) + val;
						else missingUsage.add(field);
					}
					const knownTotal = USAGE_FIELDS.reduce((sum, f) => sum + (usage[f] ?? 0), 0);
					if (USAGE_FIELDS.some((f) => usage[f] !== undefined)) usage.totalTokens = knownTotal;
					if (missingUsage.size > 0) usage.missingFields = [...missingUsage];
					if (!finalFrame()) {
						if (!event.ok) {
							result = event;
							child!.stdin.end();
						} else {
							frameIndex++;
							sendFrame();
							return;
						}
					}
					result = { ...event, usage };
					exitTimer = setTimeout(() => {
						turn?.fail(`Antigravity CLI did not exit within ${EXIT_TIMEOUT / 1000}s after result.${stderr.trim() ? ` stderr: ${stderr.trim()}` : ""}`);
						dispose(true);
					}, EXIT_TIMEOUT);
					exitTimer.unref();
				}
			});
			child.once("close", (code) => {
				if (closing) return;
				if (settling) {
					if (code === 0 && result?.ok) {
						let cursorSaved = false;
						if (options?.sessionId && conversationId && settleCursorMessages) {
							store().set({
								provider: "antigravity",
								key: options.sessionId,
								cliSessionId: conversationId,
								model,
								configHash,
								messageHashes: hashConversationMessages(settleCursorMessages),
								updatedAt: Date.now(),
							});
							cursorSaved = true;
						}
						finishSettle({ usage: result.usage, conversationId, cursorSaved });
					} else {
						finishSettle(null);
					}
					dispose(false);
					return;
				}
				if (code === 0 && result?.ok) {
					const activeTurn = turn;
					activeTurn?.finish(result.response, result.usage);
					if (activeTurn && activeTurn.getMessage().stopReason === "stop" && options?.sessionId && conversationId) {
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
				// If a resumed CLI session disappeared (restart/expiry/purge) before
				// any output reached the user, drop the stale cursor and rebuild a
				// fresh CLI session with the full conversation (chunked via frames).
				if (resumeSessionId && options?.sessionId && turn && !turn.emittedOutput && isAntigravitySessionLostError(combinedError) && !options.signal?.aborted) {
					console.warn(`[antigravity] resumed session ${resumeSessionId} not found (${combinedError.trim()}); rebuilding fresh session with full conversation history`);
					store().delete("antigravity", options.sessionId);
					noteCliDispatch(options.metadata, "cold");

					const activeTurn = turn;
					turn = undefined;
					dispose(false);
					void start({
						turn: activeTurn,
						model,
						input,
						messages: latestMessages,
						configHash,
						options,
					}).catch(error => activeTurn.fail(error instanceof Error ? error.message : String(error)));
					return;
				}
				if (resumeSessionId && options?.sessionId && isAntigravitySessionLostError(combinedError)) {
					store().delete("antigravity", options.sessionId);
				}
				turn?.fail(result?.error || stderr.trim() || FAILED);
				dispose(false);
			});
			setSignal(options?.signal);
			if (!closing) sendFrame();
		} catch (error) {
			turn?.fail(options?.signal?.aborted ? ABORTED : error instanceof Error ? error.message : String(error), options?.signal?.aborted ? "aborted" : "error");
			dispose(true);
		}
	}

	const streamFn: StreamFunction<Api, SimpleStreamOptions> = (model, context, options) => {
		const turn = new Turn(model);
		const modelArg = antigravityModelArg(model.id, options?.reasoning);
		const prep = options?.metadata?.praxisPredictPrep === true ? toClaudeInput(context.messages) : undefined;
		const isolated = prep?.tools.length === 0;
		if (isolated) options = { ...options, sessionId: undefined };
		const lastAssistant = context.messages.findLastIndex((message) => message.role === "assistant");
		const assistant = context.messages[lastAssistant];
		const ids = assistant?.role === "assistant"
			? assistant.content.flatMap((block) => block.type === "toolCall" ? [block.id] : [])
			: [];
		const held = !isolated && ids[0] ? waiting.get(ids[0]) : undefined;
		const tail = context.messages.slice(lastAssistant + 1);
		const results = tail.filter((item) => item.role === "toolResult");
		if (options?.signal?.aborted) {
			turn.fail(ABORTED, "aborted");
		} else if (held && held.sessionId === options?.sessionId && held.model === modelArg
			&& tail.length === results.length && isDeepStrictEqual(ids, held.calls.map(({ id }) => id))
			&& isDeepStrictEqual(results.map(({ toolCallId }) => toolCallId).sort(), [...ids].sort())) {
			noteCliDispatch(options?.metadata, "live");
			held.attach(turn, context.messages, results, options?.signal);
		} else {
			const input = prep ?? toClaudeInput(context.messages);

			const configHash = hashCliConfig({ model: modelArg, systemPrompt: input.systemPrompt, tools: input.tools });
			const messageHashes = hashConversationMessages(context.messages);
			// If the learner beats the terminal ack, retire it before it can save
			// an older cursor and rebuild once from the full persisted transcript.
			const retire = options?.sessionId && settlingSessions.get(options.sessionId);
			if (retire) retire();
			const matched = isolated || retire ? null : matchCliSession(store(), "antigravity", options?.sessionId, modelArg, configHash, messageHashes);
			noteCliDispatch(options?.metadata, matched ? "incremental" : "cold");

			void start({
				turn,
				model: modelArg,
				input,
				messages: context.messages,
				configHash,
				resumeSessionId: matched?.cliSessionId,
				syncedCount: matched?.syncedCount,
				isolated,
				options,
			}).catch(error => turn.fail(error instanceof Error ? error.message : String(error)));
		}
		return turn.stream;
	};

	const settleHeldTurn: AntigravityStreamFunction["settleHeldTurn"] = (match, settleOptions) => {
		let target: Held | undefined;
		if (match.toolCallIds?.length) {
			for (const id of match.toolCallIds) {
				const candidate = waiting.get(id);
				if (candidate && (!match.sessionId || candidate.sessionId === match.sessionId)) {
					target = candidate;
					break;
				}
			}
		}
		if (!target && match.sessionId) {
			for (const candidate of waiting.values()) {
				if (candidate.sessionId === match.sessionId) {
					target = candidate;
					break;
				}
			}
		}
		return target ? target.settle(settleOptions) : Promise.resolve(null);
	};

	return Object.assign(streamFn, { settleHeldTurn });
}

const DEFAULT_STREAM_KEY = Symbol.for("lh.antigravity.default-stream");
const streamGlobal = globalThis as typeof globalThis & { [DEFAULT_STREAM_KEY]?: AntigravityStreamFunction };

export const streamAntigravity: AntigravityStreamFunction = (streamGlobal[DEFAULT_STREAM_KEY] ??= createAntigravityStream());

export function settleAntigravityHeldTurn(
	match: { sessionId?: string; toolCallIds?: readonly string[] },
	options?: AntigravityHeldSettleOptions,
): Promise<AntigravityHeldSettleResult | null> {
	return streamAntigravity.settleHeldTurn(match, options);
}
