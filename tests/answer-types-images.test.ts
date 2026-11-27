import assert from "node:assert/strict";
import { test } from "node:test";
import { createCanvas } from "@napi-rs/canvas";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/api/anthropic-messages";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { normalizeSketchAnswer } from "../src/agent/tools/sketch-answer.ts";
import { MAX_LEARNER_IMAGE_BYTES } from "../src/agent/tools/learner-image-dimensions.ts";
import { newAnswerResult, toLlmMessages, asAgentMessages, type LhMessage } from "../src/core/native-messages.ts";
import { buildAnswer, quizInputBase, type QuestionData, type QuestionAnswerData } from "../src/core/question-core.ts";
import { toClaudeInput } from "../src/agent/claude-code/transcript.ts";
import { createToolBridge } from "../src/agent/claude-code/tool-bridge.ts";

const question: QuestionData = {
	id: "sketch-1", kind: "quiz", answerType: "sketch", question: "Draw a stress-strain curve.", mode: "text", options: [],
	answerSpec: { question: "Draw a stress-strain curve.", answerType: "sketch", explanation: "Show elastic and plastic regions.", referenceAnswer: "Stress vertical, strain horizontal; initial straight elastic segment, then yielding." },
	createdAt: "2026-11-09T00:00:00Z",
};

function answer(): QuestionAnswerData {
	const canvas = createCanvas(960, 540);
	const ctx = canvas.getContext("2d");
	ctx.fillStyle = "white"; ctx.fillRect(0, 0, 960, 540);
	ctx.beginPath(); ctx.moveTo(100, 450); ctx.lineTo(250, 150); ctx.lineTo(700, 90); ctx.stroke();
	return buildAnswer(question, { sketch: { mimeType: "image/png", data: canvas.toBuffer("image/png").toString("base64"), width: 960, height: 540 }, confidence: 70, thinking: "The initial segment follows Hooke's law." }, "probe");
}

const model: Model<"anthropic-messages"> = {
	id: "claude-sonnet-4-5", name: "Image transport fixture", api: "anthropic-messages", provider: "anthropic", baseUrl: "https://unused.invalid",
	reasoning: false, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 4096,
};

function history(ad: QuestionAnswerData): LhMessage[] {
	const call: AssistantMessage & { id: string } = {
		id: "assistant-sketch", role: "assistant", content: [{ type: "toolCall", id: "sketch-1", name: "probe", arguments: question.answerSpec! }],
		api: model.api, provider: model.provider, model: model.id, timestamp: 1, stopReason: "toolUse",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	};
	return [call, newAnswerResult("sketch-1", "probe", ad)];
}

test("sketch uses learner-image normalization and inline limits before persistence", async () => {
	const ad = answer();
	await normalizeSketchAnswer(ad);
	const image = ad.response!.sketch!;
	assert.equal(image.width, 960); assert.equal(image.height, 540);
	assert.ok(Buffer.from(image.data, "base64").length <= 1024 * 1024);
	assert.equal(ad.correct, undefined);
	assert.equal(ad.committed, question.answerSpec!.referenceAnswer);
});

test("sketch rejects the same oversized or invalid source images as learner-image", async () => {
	const ad = answer();
	ad.response!.sketch!.data = Buffer.alloc(MAX_LEARNER_IMAGE_BYTES + 1).toString("base64");
	await assert.rejects(normalizeSketchAnswer(ad), /25 MiB/);
	ad.response!.sketch!.data = Buffer.from("not a PNG").toString("base64");
	await assert.rejects(normalizeSketchAnswer(ad), /supported learner image/);
});

test("native model result attaches PNG separately and never embeds base64 in compact text", () => {
	const ad = answer();
	const result = newAnswerResult("sketch-1", "probe", ad);
	assert.equal(result.content[1]!.type, "image");
	assert.ok(!JSON.stringify(result.content[0]).includes(ad.response!.sketch!.data));
	const projected = toLlmMessages(asAgentMessages(history(ad)));
	const last = projected.at(-1)!;
	assert.equal(last.role, "toolResult");
	if (last.role === "toolResult") assert.deepEqual(last.content, result.content);
});

test("ordinary Anthropic API serializer includes the learner sketch as an image tool result", async () => {
	const ad = answer();
	await normalizeSketchAnswer(ad);
	let payload: unknown;
	const response = stream(model, normalizeContext({ messages: toLlmMessages(asAgentMessages(history(ad))) }), {
		apiKey: "fixture-no-network", onPayload: (value) => { payload = value; throw new Error("captured before network"); },
	});
	const result = await response.result();
	assert.equal(result.stopReason, "error");
	assert.match(result.errorMessage!, /captured before network/);
	const wire = JSON.stringify(payload);
	assert.match(wire, /"type":"tool_result"/);
	assert.match(wire, /"type":"image"/);
	assert.ok(wire.includes(ad.response!.sketch!.data));
});

test("Claude Code new-process replay preserves sketch image bytes for vision", () => {
	const ad = answer();
	const input = toClaudeInput(toLlmMessages(asAgentMessages(history(ad))));
	const image = input.userContent.find((block) => block.type === "image")!;
	assert.equal(image.type, "image");
	if (image.type === "image") assert.equal(image.source.data, ad.response!.sketch!.data);
});

test("Claude Code live MCP resume returns the submitted sketch image block", async () => {
	const bridge = await createToolBridge([{ name: "probe", description: "Pose a question", parameters: quizInputBase }]);
	const config = JSON.parse(bridge.mcpConfig) as { mcpServers: { learnharness: { url: string; headers: { Authorization: string } } } };
	const client = new Client({ name: "sketch-fixture", version: "1" });
	try {
		await client.connect(new StreamableHTTPClientTransport(new URL(config.mcpServers.learnharness.url), { requestInit: { headers: config.mcpServers.learnharness.headers } }));
		const pending = client.callTool({ name: "probe", arguments: {}, _meta: { "claudecode/toolUseId": "sketch-1" } });
		const [call] = await bridge.waitForToolCalls(1);
		const ad = answer();
		const result = newAnswerResult("sketch-1", "probe", ad);
		assert.ok(call);
		bridge.resolveToolCall(call, result);
		const received = await pending;
		assert.deepEqual(received.content, result.content);
	} finally { await client.close(); await bridge.close(); }
});
