import assert from "node:assert/strict";
import { test } from "node:test";
import { createAssistantMessageEventStream, normalizeContext, type AssistantMessage } from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";
import { isModelQuotaError, withQuotaBackup } from "../src/agent/quota-backup.ts";
import { ANTIGRAVITY_INPUT_TOO_LONG } from "../src/agent/antigravity/input.ts";

const context = normalizeContext({ messages: [{ role: "user", content: "同一轮的输入", timestamp: 1 }] });

function scripted(id: string, error: string | undefined, seen: unknown[]): PiEngine {
	return {
		model: { id, name: id, provider: "custom", api: "openai-completions", baseUrl: "http://localhost", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 2000 },
		streamFn(model, request, options) {
			seen.push({ id: model.id, request, apiKey: options?.apiKey });
			const stream = createAssistantMessageEventStream();
			const message: AssistantMessage = {
				role: "assistant", provider: model.provider, model: model.id, api: model.api, timestamp: 1,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				content: [{ type: "text", text: error ? "Incomplete" : "Full answer" }], stopReason: error ? "error" : "stop", errorMessage: error,
			};
			stream.push({ type: "start", partial: { ...message, content: [] } });
			if (error) stream.push({ type: "error", reason: "error", error: message });
			else stream.push({ type: "done", reason: "stop", message });
			return stream;
		},
	};
}

test("quota failure retries the same context once, persists the backup response and keeps using it for later calls", async () => {
	const calls: unknown[] = [];
	const primary = scripted("主模型", "Your AI credits balance is too low to continue.", calls);
	const backup = scripted("备用模型", undefined, calls);
	const { engine } = withQuotaBackup(primary, () => backup);
	const stream = engine.streamFn(engine.model, context, { apiKey: "test-primary" });
	const events = [];
	for await (const event of stream) events.push(event.type);
	assert.deepEqual(events, ["start", "text_start", "done"]);
	const result = await stream.result() as AssistantMessage & { modelFallback: string };
	assert.equal(result.modelFallback, "主模型额度不足，已改用备用模型");
	assert.equal(result.model, "备用模型");
	assert.deepEqual(result.content, [{ type: "text", text: "Full answer" }]);
	const next = await engine.streamFn(engine.model, context).result();
	assert.equal(next.model, "备用模型");
	assert.ok(!("modelFallback" in next));
	assert.deepEqual(calls, [
		{ id: "主模型", request: context, apiKey: "test-primary" },
		{ id: "备用模型", request: context, apiKey: undefined },
		{ id: "备用模型", request: context, apiKey: undefined },
	]);
});

test("a non-quota failure does not retry and a failed backup ends the turn", async () => {
	const calls: unknown[] = [];
	const failed = scripted("备用模型", "HTTP 429: rate_limit_exceeded", calls);
	for (const [error, count] of [["HTTP 500", 1], ["429 Too Many Requests", 2]] as const) {
		calls.length = 0;
		const { engine } = withQuotaBackup(scripted("主模型", error, calls), () => failed);
		const result = await engine.streamFn(engine.model, context).result();
		assert.equal(result.stopReason, "error");
		assert.equal(calls.length, count);
	}
	assert.ok(!isModelQuotaError("Invalid model alias ending in 429"));
});

test("input overflow reuses the unchanged context and attaches the long-content notice", async () => {
	const calls: unknown[] = [];
	const primary = scripted("Antigravity", ANTIGRAVITY_INPUT_TOO_LONG, calls);
	const backup = scripted("Grok", undefined, calls);
	const { engine } = withQuotaBackup(primary, async () => backup, { onlyLongInput: true });
	const result = await engine.streamFn(engine.model, context, { apiKey: "primary-only" }).result();
	assert.equal(result.model, "Grok");
	assert.equal((result as AssistantMessage & { modelFallback?: string }).modelFallback, "内容较长，本轮改用备用模型");
	assert.deepEqual(calls, [
		{ id: "Antigravity", request: context, apiKey: "primary-only" },
		{ id: "Grok", request: context, apiKey: undefined },
	]);
});
