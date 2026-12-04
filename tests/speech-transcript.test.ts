import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createSpeechProxy } from "../src/server/speech.ts";
import { readModelServices } from "../src/core/model-services.ts";

const dataDir = mkdtempSync(join(tmpdir(), "lh-test-speech-tidy-"));
process.env.LH_DATA_DIR = dataDir;
after(() => rmSync(dataDir, { recursive: true, force: true }));
const { writeSettings } = await import("../src/store/settings.ts");
const { improveTranscript } = await import("../src/server/speech-transcript.ts");

test("keeps the cleanup assignment separate from review and uses only the chosen model", async (t) => {
	const speechTidy = { provider: "custom", id: "chosen-for-speech" };
	const review = { provider: "claude-code", id: "opus" };
	const settings = readModelServices({ modelServices: { defaults: { speechTidy, review } } });
	assert.deepEqual(settings.defaults, { speechTidy, review });
	t.after(() => { writeSettings({ version: 1 }); });
	writeSettings({ version: 1, modelServices: settings });
	const tried: string[] = [];
	const raw = "假的说法一定不对因为玻璃的质量没有变";
	const question = "甲认为一部分原子被挤出去了，甲的说法对吗？";
	const result = await improveTranscript(raw, question, "zh", {
		complete: async (spec, request) => {
			tried.push(spec.id);
			assert.match(JSON.stringify(request.messages), /甲认为一部分原子被挤出去了/);
			return JSON.stringify({ text: "甲的说法必定不对，因为玻璃的质量没有变。" });
		},
	});
	assert.deepEqual(tried, ["chosen-for-speech"]);
	assert.deepEqual(result, { text: "甲的说法必定不对，因为玻璃的质量没有变。", rawText: raw, postprocessed: true });
});

test("allows spoken numbers to be formatted while rejecting changed values, precision, signs and order", async (t) => {
	writeSettings({ version: 1, modelServices: { defaults: { speechTidy: { provider: "custom", id: "fixture" } } } });
	t.after(() => writeSettings({ version: 1 }));
	const raw = "甲用负五点零零摄氏度测了两次两次都提高百分之八";
	const valid = "甲用 -5.00 °C 测了 2 次，2 次都提高 8%。";
	const result = await improveTranscript(raw, "温度实验", "zh", {
		complete: async () => JSON.stringify({ text: valid }),
	});
	assert.equal(result.text, valid);
	assert.equal(result.postprocessed, true);
	for (const changed of [
		valid.replace("2 次，2 次", "2 次"),
		valid.replace("-5.00", "-5.0"),
		valid.replace("8%", "9%"),
		valid.replace("8%", "8"),
		"甲测了 2 次，-5.00 °C 时 2 次都提高 8%。",
	]) {
		const unprocessed = await improveTranscript(raw, "", "zh", { complete: async () => JSON.stringify({ text: changed }) });
		assert.deepEqual(unprocessed, { text: raw, rawText: raw, postprocessed: false });
	}
});

test("passes question hints to the recognizer and retries cleanup on text without sending audio again", async () => {
	const question = "为什么玻璃的体积变小了？";
	const text = "因为原子间距变小";
	let recognized = 0;
	let edited = 0;
	const proxy = createSpeechProxy({
		fetch: async (url, init) => {
			recognized++;
			const form = await new Request(url, init).formData();
			assert.equal(form.get("engine"), null);
			assert.match(String(form.get("hotwords")), /玻璃/);
			assert.equal(form.get("hotwords"), form.get("initial_prompt"));
			return Response.json({ text, lang: "zh" });
		},
		improveTranscript: async (rawText, context, lang) => {
			assert.equal(context, question);
			assert.equal(lang, "zh");
			return ++edited === 1 ? { text: rawText, rawText, postprocessed: false }
				: { text: rawText + "。", rawText, postprocessed: true };
		},
	});
	const form = new FormData();
	form.set("audio", new Blob(["audio"], { type: "audio/mp4" }), "recording.mp4");
	form.set("context", question);
	form.set("enhance", "true");
	const url = "http://local.test/api/speech/stt";
	const response = await proxy(new Request(url, { method: "POST", body: form }), "stt");
	assert.deepEqual(await response.json(), { text, lang: "zh", rawText: text, postprocessed: false });
	const retry = await proxy(new Request(url, {
		method: "POST", headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ text, context: question, lang: "zh" }),
	}), "stt");
	assert.deepEqual(await retry.json(), { text: text + "。", rawText: text, postprocessed: true });
	assert.equal(recognized, 1);
});

test("foreign spoken analysis fallback forwards verbatim speech without question hints", async () => {
	const transcript = "I study 材料 and photograph 夕阳.";
	const proxy = createSpeechProxy({
		fetch: async (url, init) => {
			const form = await new Request(url, init).formData();
			assert.equal(form.get("initial_prompt"), null);
			assert.equal(form.get("hotwords"), null);
			assert.equal(form.get("enhance"), null);
			return Response.json({ transcript, lang: "en", analysisFailed: true });
		},
		improveTranscript: async () => assert.fail("foreign spoken analysis must keep the original words"),
	});
	const form = new FormData();
	form.set("audio", new Blob(["audio"], { type: "audio/mp4" }), "recording.mp4");
	form.set("lang", "en");
	form.set("context", "Question");
	form.set("initial_prompt", "Question");
	form.set("hotwords", "Question");
	form.set("enhance", "true");
	const response = await proxy(new Request("http://local.test/api/speech/analyze", { method: "POST", body: form }), "analyze");
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { transcript, lang: "en", analysisFailed: true });
});

test("without a chosen cleanup model, returns the original without invoking a provider", async () => {
	writeSettings({ version: 1 });
	const text = "第一，一个想法";
	const result = await improveTranscript(text, "", "zh", { complete: async () => assert.fail("unexpected provider call") });
	assert.deepEqual(result, { text, rawText: text, postprocessed: false });
});
