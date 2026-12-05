import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, it } from "node:test";
import { GET as apiGet, POST as apiPost } from "../app/api/[...path]/route.ts";
import { POST as analyze } from "../app/api/speech/analyze/route.ts";

const seen: { method?: string; url?: string; contentType?: string; body?: string } = {};
let upstream: Server;
let previousSpeechUrl: string | undefined;

before(async () => {
	upstream = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			seen.method = request.method;
			seen.url = request.url;
			seen.contentType = request.headers["content-type"];
			seen.body = Buffer.concat(chunks).toString("utf8");
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end(JSON.stringify({ transcript: "hello", words: [], notes: [] }));
		});
	});
	await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const address = upstream.address();
	assert.ok(address && typeof address === "object");
	previousSpeechUrl = process.env.LH_SPEECH_URL;
	process.env.LH_SPEECH_URL = `http://127.0.0.1:${address.port}`;
});

after(async () => {
	if (previousSpeechUrl === undefined) delete process.env.LH_SPEECH_URL;
	else process.env.LH_SPEECH_URL = previousSpeechUrl;
	await new Promise<void>((resolve, reject) => upstream.close((error) => (error ? reject(error) : resolve())));
});

it("accepts multipart audio on /api/speech/analyze and returns the analysis", async () => {
	const form = new FormData();
	form.set("audio", new Blob([new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4])], { type: "audio/wav" }), "recording.wav");
	form.set("lang", "en");
	const response = await analyze(new Request("http://localhost/api/speech/analyze", { method: "POST", body: form }));
	assert.equal(response.status, 200);
	assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
	assert.deepEqual(await response.json(), { transcript: "hello", words: [], notes: [] });
	assert.equal(seen.method, "POST");
	assert.equal(seen.url, "/analyze");
	assert.match(seen.contentType ?? "", /^multipart\/form-data; boundary=/);
	assert.match(seen.body ?? "", /RIFF/);
});

it("answers unmatched API multipart POSTs with a JSON 404 instead of a Server Action 409", async () => {
	const form = new FormData();
	form.set("audio", new Blob(["recorded bytes"], { type: "audio/wav" }), "recording.wav");
	const response = await apiPost(new Request("http://localhost/api/speech/typo", { method: "POST", body: form }));
	assert.equal(response.status, 404);
	assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
	assert.deepEqual(await response.json(), { error: "Not found" });
	assert.equal(apiGet(new Request("http://localhost/api/speech/typo")).status, 404);
});

it("maps direct feedback and sends only the actual recording, language and shadow target", async () => {
	const { createSpeechProxy } = await import("../src/server/speech.ts");
	const heard = "Um, I analysis 半导体.";
	const observations = [{ category: "grammar" as const, excerpt: "I analysis", detail: "Use a verb here." }];
	const chineseTerms = [{ chinese: "半导体", english: "semiconductor" }];
	const recast = "I analyze semiconductors.";
	const proxy = createSpeechProxy({
		fetch: async () => assert.fail("direct audio should use a single engine"),
		improveTranscript: async () => assert.fail("foreign transcripts stay verbatim"),
		analyzeDirectAudio: async ({ audio, lang, native, expected }) => {
			assert.equal(await audio.text(), "test audio");
			assert.equal(lang, "en-US");
			assert.equal(native, "zh-CN");
			assert.equal(expected, "I analyze semiconductors.");
			return { model: "gemini-4-hydrogen-low", verbatimTranscript: heard, observations, chineseTerms, recast };
		},
	});
	const form = new FormData();
	form.set("audio", new Blob(["test audio"]), "recording.webm");
	form.set("lang", "en-US");
	form.set("native", "zh-CN");
	form.set("text", "I analyze semiconductors.");
	form.set("context", "Do not pass this question to the engine");
	form.set("enhance", "true");
	const res = await proxy(new Request("http://localhost/api/speech/analyze", { method: "POST", body: form }), "analyze");
	assert.equal(res.status, 200);
	assert.deepEqual(await res.json(), {
		transcript: heard, rawText: heard, lang: "en-US", postprocessed: false, scoringMode: "direct-audio",
		engine: "antigravity:gemini-4-hydrogen-low", reference: "expected", pronunciation: null, words: [],
		observations, chineseTerms, recast, notes: [],
	});
});

it("delivers structured Antigravity failures without trying STT", async () => {
	const { createSpeechProxy } = await import("../src/server/speech.ts");
	const { DirectAudioError } = await import("../src/server/antigravity-speech.ts");
	const proxy = createSpeechProxy({
		fetch: async () => assert.fail("failed direct audio should not switch engines"),
		analyzeDirectAudio: async () => { throw new DirectAudioError("antigravity_not_signed_in", "Sign in to the CLI"); },
	});
	const form = new FormData();
	form.set("audio", new Blob(["audio"]), "recording.mp3");
	form.set("lang", "fr");
	const res = await proxy(new Request("http://localhost/api/speech/analyze", { method: "POST", body: form }), "analyze");
	assert.equal(res.status, 503);
	assert.deepEqual(await res.json(), { error: "Sign in to the CLI", code: "antigravity_not_signed_in" });
});

it("uses SenseVoice and text coaching when local analysis is selected", async () => {
	const { createSpeechProxy } = await import("../src/server/speech.ts");
	const proxy = createSpeechProxy({
		localAnalysis: true,
		analyzeDirectAudio: async () => assert.fail("local mode should not contact Antigravity"),
		fetch: async (_url, init) => {
			const form = init?.body as FormData;
			assert.equal(form.get("engine"), "sensevoice");
			assert.equal(await (form.get("audio") as File).text(), "recording");
			return Response.json({ transcript: "I am agree.", engine: "sensevoice", lang: "en" });
		},
		coachRecognizedSpeech: async (text, target, native, expected) => {
			assert.deepEqual([text, target, native, expected], ["I am agree.", "en", "zh-CN", ""]);
			return { recast: "I agree.", feedbackModel: "test-model" };
		},
	});
	const form = new FormData();
	form.set("audio", new Blob(["recording"]), "recording.wav");
	form.set("lang", "en");
	form.set("native", "zh-CN");
	const response = await proxy(new Request("http://localhost/api/speech/analyze", { method: "POST", body: form }), "analyze");
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), {
		transcript: "I am agree.", rawText: "I am agree.", lang: "en", engine: "sensevoice", recast: "I agree.", feedbackModel: "test-model",
	});
});
