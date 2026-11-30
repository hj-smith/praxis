import assert from "node:assert/strict";
import type { AsyncLocalStorage } from "node:async_hooks";
import type { BackgroundCapture } from "../src/agent/background-capture.ts";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import { Type } from "typebox";
import type { PiEngine } from "../src/agent/models.ts";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-background-capture-"));
const originalEnv = process.env;
const originalFetch = globalThis.fetch;
fs.mkdirSync(path.join(scratch, "home"));
fs.writeFileSync(path.join(scratch, "auth.json"), "{}");
process.env = {
	...(originalEnv.NODE_TEST_CONTEXT ? { NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT } : {}),
	...(originalEnv.NODE_OPTIONS ? { NODE_OPTIONS: originalEnv.NODE_OPTIONS } : {}),
	NODE_ENV: "test", HOME: path.join(scratch, "home"),
	LH_DATA_DIR: path.join(scratch, "data"), LH_AUTH_FILE: path.join(scratch, "auth.json"),
};
globalThis.fetch = async () => { throw new Error("CLOSED: unexpected external request"); };
after(() => {
	process.env = originalEnv;
	globalThis.fetch = originalFetch;
	fs.rmSync(scratch, { recursive: true, force: true });
});

const { createBackgroundCapture, backgroundCaptureEnabled, backgroundCaptureDir, capturePreparedBackgroundPayload } = await import("../src/agent/background-capture.ts");
const { runSubagent } = await import("../src/agent/subagents/pi-run.ts");
const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-completions");
const { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } = await import("@earendil-works/pi-ai");
const model = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "../node_modules/@earendil-works/pi-ai/dist/providers/data/nvidia.json"), "utf8"))["openai-completions"]["chat:deepseek-ai/deepseek-v4.1-flash"] as Model<"openai-completions">;
const identity = { provider: model.provider, id: model.id, api: model.api };
const { runPdfReaderAgent } = await import("../src/agent/subagents/pdf-reader.ts");
const { runVisualMaker } = await import("../src/agent/subagents/visual-maker.ts");
const { createCanvas } = await import("@napi-rs/canvas");
const fixturePng = createCanvas(8, 8).toBuffer("image/png");
const headless = {
	available: () => true, unavailableReason: () => null,
	runDemo: async () => { throw new Error("Unexpected browser operation"); },
	renderSvg: async () => fixturePng,
	renderPdfPages: async (_file: string, pages: number[]) => pages.map((page) => ({ page, png: fixturePng })),
};
function setup(t: TestContext, selection = "auditor") {
	const dir = fs.mkdtempSync(path.join(scratch, "captures-"));
	const previous = backgroundCaptureDir.current;
	backgroundCaptureDir.current = dir;
	process.env.LH_BACKGROUND_CAPTURE = selection;
	t.after(() => { backgroundCaptureDir.current = previous; delete process.env.LH_BACKGROUND_CAPTURE; });
	return dir;
}
function readCapture(dir: string) {
	const files = fs.readdirSync(dir);
	assert.equal(files.length, 1, "Only one final file, never earlier requests or temporary files");
	return JSON.parse(fs.readFileSync(path.join(dir, files[0]!), "utf8"));
}
function sse(toolName: string, thinking: string, modelId = model.id) {
	const chunk = {
		id: "offline", object: "chat.completion.chunk", created: 1, model: modelId,
		choices: [{ index: 0, delta: { role: "assistant", reasoning_content: thinking,
			tool_calls: [{ index: 0, id: `call_${toolName}`, type: "function", function: { name: toolName, arguments: "{}" } }],
		}, finish_reason: "tool_calls" }],
		usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		status: 200, headers: { "content-type": "text/event-stream", "x-private-header": "NEVER_RECORD_THIS_HEADER" },
	});
}
const tools = ["list_sessions", "submit_review"].map((name) => ({
	name, label: name, description: "Offline fixture", parameters: Type.Object({}),
	execute: async () => ({ content: [{ type: "text" as const, text: name === "list_sessions" ? "SYNTHETIC_SESSION_INDEX" : "Review accepted." }], details: {} }),
}));
function fakeEngine(failSecond = false, fixtureModel = model, payloads?: Array<{ messages: Array<{ role: string; reasoning_content?: string; tool_calls: Array<{ function: { name: string } }>; content: string }> }>): PiEngine {
	let calls = 0;
	return { model: fixtureModel, level: "high", streamFn: (selected, context, options) => streamSimple(selected as typeof model, context, {
		...options, apiKey: "NEVER_RECORD_THIS_FAKE_KEY",
		fetch: async (_url, init) => {
			const request = JSON.parse(String(init?.body));
			assert.equal(request.stream, true);
			payloads?.push(request);
			calls++;
			if (calls === 2 && failSecond) throw Object.assign(new TypeError("fetch failed"), {
				cause: Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" }),
			});
			assert.ok(calls <= 2, "No hidden retries or extra model calls");
			return calls === 1 ? sse("list_sessions", "FIRST_THINKING", fixtureModel.id) : sse("submit_review", "FINAL_THINKING", fixtureModel.id);
		},
	}) };
}

test("capture is off by default; role lists and all select only requested workers", (t) => {
	const dir = setup(t, "");
	assert.equal(backgroundCaptureEnabled("auditor"), false);
	assert.equal(createBackgroundCapture({ role: "auditor", runId: "off" }), undefined);
	process.env.LH_BACKGROUND_CAPTURE = "auditor, extractor";
	assert.equal(backgroundCaptureEnabled("auditor"), true);
	assert.equal(backgroundCaptureEnabled("extractor"), true);
	assert.equal(backgroundCaptureEnabled("pdfReader"), false);
	process.env.LH_BACKGROUND_CAPTURE = "all";
	assert.equal(backgroundCaptureEnabled("pdfReader"), true);
	assert.equal(backgroundCaptureEnabled("researcher"), true);
	assert.deepEqual(fs.readdirSync(dir), [], "No eager files or directories per disabled run");
});

test("only latest request remains; snapshots do not mutate inputs and redact transport secrets", (t) => {
	const dir = setup(t);
	const capture = createBackgroundCapture({ role: "auditor", runId: "unit", sourceId: "../../source" })!;
	capture.begin(model, { messages: ["OLD_REQUEST_ONLY"] }, "high");
	capture.reply({ role: "assistant", content: [{ type: "text", text: "OLD_RESPONSE_ONLY" }], stopReason: "stop" } as AssistantMessage);
	capture.begin(model, { messages: ["new context"] }, "high");
	const payload = { messages: [{ role: "user", content: "new payload" }], headers: { authorization: "private" }, config: { api_key: "private", access_token: "private" } };
	capture.payload(payload, model);
	assert.equal(payload.config.api_key, "private", "Capture must not mutate the actual provider request");
	payload.messages[0]!.content = "later mutation";
	capture.finish();
	const result = readCapture(dir);
	assert.deepEqual(result.request.model, identity);
	assert.equal(result.request.thinkingLevel, "high");
	assert.equal(result.request.format, "provider");
	assert.equal(result.request.payload.messages[0].content, "new payload");
	assert.equal(result.request.payload.headers, "[redacted]");
	assert.equal(result.request.payload.config.api_key, "[redacted]");
	assert.equal(result.request.payload.config.access_token, "[redacted]");
	assert.equal(result.response, null, "New request cannot retain a stale successful response");
	assert.equal(result.timings.length, 2);
	assert.ok(!JSON.stringify(result).includes("OLD_REQUEST_ONLY"));
	assert.ok(!JSON.stringify(result).includes("OLD_RESPONSE_ONLY"));
	if (process.platform !== "win32") {
		const file = path.join(dir, fs.readdirSync(dir)[0]!);
		assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	}
});

test("real native adapter replays thinking and tool results without writing a capture", async (t) => {
	const dir = setup(t);
	const payloads: NonNullable<Parameters<typeof fakeEngine>[2]> = [];
	const result = await runSubagent(tools, {
		role: "auditor", engine: fakeEngine(false, model, payloads), systemPrompt: "Synthetic audit instructions.", prompt: "Synthetic findings.",
		chatId: "src_fixture", maxTurns: 3, shouldStop: (message) => message.content.some((part) => part.type === "toolCall" && part.name === "submit_review"),
	});
	assert.equal(payloads.length, 2);
	const previous = payloads[1]!.messages.find((message) => message.role === "assistant")!;
	assert.equal(previous.reasoning_content, "FIRST_THINKING");
	assert.equal(previous.tool_calls[0]?.function.name, "list_sessions");
	assert.match(payloads[1]!.messages.at(-1)!.content, /SYNTHETIC_SESSION_INDEX/);
	const reply = result.newMessages.findLast((m) => m.role === "assistant") as AssistantMessage;
	assert.ok(reply.content.some((part) => part.type === "thinking" && part.thinking === "FINAL_THINKING"));
	assert.ok(reply.content.some((part) => part.type === "toolCall" && part.name === "submit_review"));
	assert.match(JSON.stringify(result.newMessages), /Review accepted/);
	assert.deepEqual(fs.readdirSync(dir), []);
});

for (const id of ["chat:xiaomi/mimo-v2.6-pro", "chat:deepseek/deepseek-v4.1-flash"]) {
	test(`OpenRouter ${id}: returned thinking and final submit reach the worker`, async (t) => {
		const dir = setup(t);
		const catalog = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "../node_modules/@earendil-works/pi-ai/dist/providers/data/openrouter.json"), "utf8"));
		const fixtureModel = catalog["openai-completions"][id] as typeof model;
		assert.ok(fixtureModel, "Use the actual installed model definition, never a live provider");
		const payloads: NonNullable<Parameters<typeof fakeEngine>[2]> = [];
		const result = await runSubagent(tools, {
			role: "auditor", engine: fakeEngine(false, fixtureModel, payloads), systemPrompt: "Fixture", prompt: "Fixture", maxTurns: 2,
		});
		assert.match(JSON.stringify(payloads[1]), /FIRST_THINKING/);
		assert.match(JSON.stringify(payloads[1]), /SYNTHETIC_SESSION_INDEX/);
		assert.match(JSON.stringify(result.newMessages), /FINAL_THINKING/);
		assert.match(JSON.stringify(result.newMessages), /submit_review/);
		assert.deepEqual(fs.readdirSync(dir), []);
	});
}

test("a failed continuation reports the provider error without writing a capture", async (t) => {
	const dir = setup(t);
	await assert.rejects(runSubagent(tools, { role: "auditor", engine: fakeEngine(true), systemPrompt: "Fixture", prompt: "Fixture", maxTurns: 3 }), /waiting for response headers/);
	assert.deepEqual(fs.readdirSync(dir), []);
});

test("workers run concurrently with the old all flag set", async (t) => {
	const dir = setup(t, "all");
	await Promise.all((["researcher", "extractor"] as const).map(async (role) => {
		const payloads: NonNullable<Parameters<typeof fakeEngine>[2]> = [];
		const result = await runSubagent(tools, { role, engine: fakeEngine(false, model, payloads), systemPrompt: "Fixture", prompt: `Request for ${role}`, maxTurns: 2 });
		assert.match(JSON.stringify(payloads[1]), new RegExp(`Request for ${role}`));
		assert.match(JSON.stringify(result.newMessages), /FINAL_THINKING/);
	}));
	assert.deepEqual(fs.readdirSync(dir), []);
});

test("prepared-payload observer uses the process-wide context shared by route module instances", async (t) => {
	const dir = setup(t);
	const capture = createBackgroundCapture({ role: "auditor", runId: "shared-context" })!;
	capture.begin(model, { messages: [] });
	const shared = (globalThis as typeof globalThis & { __lhBackgroundCaptureContext?: AsyncLocalStorage<BackgroundCapture> }).__lhBackgroundCaptureContext;
	assert.ok(shared);
	await shared.run(capture, async () => {
		await Promise.resolve();
		capturePreparedBackgroundPayload({ model: "final-prepared-model", input: [] }, model);
	});
	capture.finish();
	const record = readCapture(dir);
	assert.equal(record.request.format, "provider");
	assert.equal(record.request.payload.model, "final-prepared-model");
});

test("cancelled requests report abort without writing a capture", async (t) => {
	const dir = setup(t);
	const controller = new AbortController();
	let entered!: () => void;
	const fetchEntered = new Promise<void>((resolve) => { entered = resolve; });
	const engine: PiEngine = { model, level: "high", streamFn: (selected, context, options) => streamSimple(selected as typeof model, context, {
		...options, apiKey: "offline-fixture",
		fetch: async (_url, init) => {
			entered();
			return new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new DOMException("Fixture cancelled", "AbortError")), { once: true });
			});
		},
	}) };
	const running = runSubagent([], { role: "auditor", engine, systemPrompt: "Fixture", prompt: "Cancelled fixture", maxTurns: 1, abortSignal: controller.signal });
	const rejected = assert.rejects(running, { name: "AbortError" });
	await fetchEntered;
	controller.abort();
	await rejected;
	assert.deepEqual(fs.readdirSync(dir), []);
});

test("unselected background roles produce no captures while running normally", async (t) => {
	const dir = setup(t, "auditor");
	const faux = createFauxCore({});
	faux.setResponses([fauxAssistantMessage([fauxText("Not captured.")])]);
	await runSubagent([], { role: "extractor", engine: { model: faux.getModel(), streamFn: faux.streamSimple }, prompt: "Fixture", systemPrompt: "Fixture", maxTurns: 1 });
	assert.deepEqual(fs.readdirSync(dir), []);
});

for (const role of ["pdfReader", "visualMaker"] as const) {
	for (const selection of [role, "all", "auditor"]) {
		test(`${role} streams a rendered-image session without disk logging with ${selection} enabled`, async (t) => {
			const dir = setup(t, selection);
			const faux = createFauxCore({});
			const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"></svg>';
			faux.setResponses([
				fauxAssistantMessage(role === "pdfReader"
					? [fauxToolCall("pdf_render", { pages: "1" }, { id: "render" })]
					: [fauxToolCall("write_svg", { svg }, { id: "write" }), fauxToolCall("render_svg", {}, { id: "render" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText(`FINAL_${role}_REPLY`)]),
			]);
			const requests: string[] = [];
			const engine: PiEngine = { model: faux.getModel(), streamFn: (selected, context, options) => {
				requests.push(JSON.stringify(context));
				return faux.streamSimple(selected, context, options);
			} };
			let calls = 0;
			const opts = { engine, headless, chatId: `fixture_${role}`, onUsage: () => { calls++; } };
			if (role === "pdfReader") {
				const result = await runPdfReaderAgent({ path: path.join(import.meta.dirname, "fixtures/sample-3page.pdf"), question: "Synthetic figure?" }, opts);
				assert.equal(result.brief, "FINAL_pdfReader_REPLY");
				assert.deepEqual(result.pagesRead, [1]);
			} else {
				const result = await runVisualMaker({ brief: "Synthetic figure." }, opts);
				assert.equal(result.svg, svg);
				assert.equal(result.notes, "FINAL_visualMaker_REPLY");
			}
			assert.equal(calls, 2);
			assert.match(requests[1]!, /image\/png/);
			assert.match(requests[1]!, role === "pdfReader" ? /pdf_render/ : /render_svg/);
			assert.deepEqual(fs.readdirSync(dir), []);
		});
	}
	test(`${role} actual entrypoint retains provider failures`, async (t) => {
		const dir = setup(t, role);
		const opts = { engine: fakeEngine(true), headless };
		const result = role === "pdfReader"
			? await runPdfReaderAgent({ path: path.join(import.meta.dirname, "fixtures/sample-3page.pdf"), question: "Fixture?" }, opts)
			: await runVisualMaker({ brief: "Fixture" }, opts);
		assert.match(JSON.stringify(result), /waiting for response headers/);
		assert.deepEqual(fs.readdirSync(dir), []);
	});
}

test("recording failures and unserializable payloads never throw into a worker", (t) => {
	const dir = setup(t);
	const capture = createBackgroundCapture({ role: "auditor", runId: "cyclic" })!;
	const cyclic: Record<string, unknown> = {};
	cyclic.self = cyclic;
	capture.begin(model, cyclic);
	capture.finish(new Error("Fixture failure", { cause: new Error("Nested failure") }));
	assert.match(readCapture(dir).request.payload.captureError, /serialized/);
	assert.equal(readCapture(dir).error.cause.message, "Nested failure");
	const blocked = path.join(scratch, "not-a-directory");
	fs.writeFileSync(blocked, "fixture");
	backgroundCaptureDir.current = blocked;
	const bad = createBackgroundCapture({ role: "auditor", runId: "blocked" })!;
	const warn = console.warn;
	let warnings = 0;
	console.warn = () => { warnings++; };
	t.after(() => { console.warn = warn; });
	assert.doesNotThrow(() => { bad.begin(model, {}); bad.finish(new Error("Fixture")); });
	assert.equal(warnings, 1, "One warning per run, no endless debug-log errors");
});

test("named core workers retain session identity and await checkpoint hooks", async t => {
	const dir = setup(t, "all");
	const faux = createFauxCore({});
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("checkpoint", {})], { stopReason: "toolUse" }),
		fauxAssistantMessage("Finished after checkpoint."),
	]);
	let assistantSaved = false, resultSaved = false, requests = 0;
	const sessions: Array<string | undefined> = [];
	const engine: PiEngine = { model: faux.getModel(), streamFn: (selected, context, options) => {
		sessions.push(options?.sessionId);
		if (sessions.length === 2) assert.equal(resultSaved, true, "tool result checkpoint precedes continuation");
		return faux.streamSimple(selected, context, options);
	} };
	await runSubagent([{ name: "checkpoint", label: "checkpoint", description: "Offline checkpoint", parameters: Type.Object({}), execute: async () => {
		assert.equal(assistantSaved, true, "assistant checkpoint precedes side effect");
		return { content: [{ type: "text", text: "saved tool result" }], details: null };
	} }], {
		role: "researcher", engine, systemPrompt: "Fixture", prompt: "Fixture", maxTurns: 2,
		beforeRequest: async () => { await Promise.resolve(); requests++; },
		onEvent: async event => {
			if (event.type === "message_end" && event.message.role === "assistant") { await Promise.resolve(); assistantSaved = true; }
			if (event.type === "tool_execution_end") { await Promise.resolve(); resultSaved = true; }
		},
	});
	assert.equal(requests, 2); assert.equal(sessions.length, 2); assert.equal(typeof sessions[0], "string"); assert.equal(sessions[1], sessions[0]);
	assert.deepEqual(fs.readdirSync(dir), []);
});

test("explicit plugin engines have native per-run sessions but no fabricated role capture even under all", async t => {
	const dir = setup(t, "all");
	const faux = createFauxCore({}); const sessions: Array<string | undefined> = [];
	const engine: PiEngine = { model: faux.getModel(), streamFn: (selected, context, options) => {
		sessions.push(options?.sessionId); return faux.streamSimple(selected, context, options);
	} };
	for (let i = 0; i < 2; i++) {
		faux.setResponses([fauxAssistantMessage("Private plugin result.")]);
		await runSubagent([], { engine, chatId: "not-a-core-job", systemPrompt: "Plugin instructions", prompt: "Explicit task", maxTurns: 1 });
	}
	assert.equal(sessions.length, 2); assert.equal(typeof sessions[0], "string"); assert.notEqual(sessions[0], sessions[1]);
	assert.deepEqual(fs.readdirSync(dir), []);
});
