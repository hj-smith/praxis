import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { createSpeechProxy } from "../src/server/speech.ts";

const mp3 = new Uint8Array([255, 243, 100, 196]);

function ttsRequest(input: { text: string; lang: string; voice?: string; speed?: number; engine?: string }) {
	return new Request("http://localhost/api/speech/tts", {
		method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
	});
}

function mockEdge(test: TestContext) {
	const ssml: string[] = [];
	test.mock.method(globalThis, "fetch", async (url: string | URL, init: RequestInit) => {
		const address = new URL(url);
		if (address.hostname === "dev.microsofttranslator.com") {
			const claims = Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 600 })).toString("base64url");
			return Response.json({ r: "test-region", t: `header.${claims}.signature` });
		}
		assert.equal(address.href, "https://test-region.tts.speech.microsoft.com/cognitiveservices/v1");
		ssml.push(init.body as string);
		return new Response(mp3, { headers: { "Content-Type": "audio/mpeg" } });
	});
	return ssml;
}

it("sends an edge-prefixed voice directly to Edge and returns MP3", async (test) => {
	const ssml = mockEdge(test);
	const local = test.mock.fn(async () => new Response(null, { status: 500 }));
	const proxy = createSpeechProxy({ fetch: local });
	const response = await proxy(ttsRequest({ text: `A & B < > " '`, lang: "en", voice: "edge:en-US-AvaNeural", speed: 1.2 }), "tts");
	assert.equal(local.mock.callCount(), 0);
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("x-engine"), "edge");
	assert.equal(response.headers.get("content-type"), "audio/mpeg");
	assert.equal(response.headers.get("cache-control"), "no-store");
	assert.deepEqual(new Uint8Array(await response.arrayBuffer()), mp3);
	assert.match(ssml[0]!, /<voice name="en-US-AvaNeural"><prosody rate="\+20%">A &amp; B &lt; &gt; &quot; &apos;<\/prosody>/);
});

it("uses the language's Edge default when the local connection is refused", async (test) => {
	const ssml = mockEdge(test);
	const local = test.mock.fn(async () => { throw new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") }); });
	const proxy = createSpeechProxy({ fetch: local });
	const response = await proxy(ttsRequest({ text: "你好", lang: "zh-CN", voice: "local-preset", engine: "auto" }), "tts");
	assert.equal(local.mock.callCount(), 1);
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("x-engine"), "edge");
	assert.match(ssml[0]!, /xml:lang="zh-CN"><voice name="zh-CN-XiaoxiaoMultilingualNeural"/);
});

it("preserves the local timeout error without calling Edge", async (test) => {
	const edge = test.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected Edge request"));
	const proxy = createSpeechProxy({ timeoutMs: 5, fetch: async () => new Promise<Response>(() => {}) });
	const response = await proxy(ttsRequest({ text: "Hello", lang: "en" }), "tts");
	assert.equal(response.status, 503);
	assert.deepEqual(await response.json(), {
		error: "Speech request timed out after 5 ms",
		code: "speech_unavailable",
	});
	assert.equal(edge.mock.callCount(), 0);
});

it("uses escaped UTF-8 chunks in order and leaves a local synthesis error on the local engine", async (test) => {
	const ssml = mockEdge(test);
	const proxy = createSpeechProxy({ fetch: async () => Response.json({ detail: "VoxCPM2: out of memory" }, { status: 503 }) });
	const failed = await proxy(ttsRequest({ text: "Hello", lang: "en" }), "tts");
	assert.equal(failed.status, 503);
	assert.deepEqual(await failed.json(), { detail: "VoxCPM2: out of memory" });
	assert.equal(ssml.length, 0);

	const text = "原&文😀".repeat(500);
	const response = await proxy(ttsRequest({ text, lang: "zh-TW", engine: "edge" }), "tts");
	assert.equal((await response.arrayBuffer()).byteLength, mp3.byteLength * ssml.length);
	const parts = ssml.map((body) => body.match(/<prosody[^>]+>(.*)<\/prosody>/u)![1]!);
	assert.ok(parts.length > 1);
	assert.ok(parts.every((part) => Buffer.byteLength(part) <= 1800));
	assert.equal(parts.join("").replaceAll("&amp;", "&"), text);
});
