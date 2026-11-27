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
