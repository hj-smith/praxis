import assert from "node:assert/strict";
import { it } from "node:test";
import { readUploadFormData } from "../lib/bounded-form-data.ts";

it("reads the actual multipart bytes without relying on Content-Length", async () => {
	const form = new FormData();
	const text = "a".repeat(27 * 1024 * 1024);
	form.append("file", new File([text], "notes.txt"));
	const upload = new Request("http://localhost/upload", { method: "POST", body: form, headers: { "content-length": "1" } });
	const parsed = await readUploadFormData(upload, new AbortController().signal);
	const file = parsed.get("file") as File;
	assert.equal(file.name, "notes.txt");
	assert.equal(file.size, text.length);
	assert.equal(await file.text(), text);
});

it("cancels an aborted tee without waiting for the untouched other consumer", async () => {
	const [left, right] = new ReadableStream<Uint8Array>({ pull() {} }).tee();
	const abort = new AbortController();
	try {
		const upload = new Request("http://localhost/upload", { method: "POST", body: left, duplex: "half",
			headers: { "content-type": "multipart/form-data; boundary=test" },
		} as RequestInit);
		const reading = readUploadFormData(upload, abort.signal);
		abort.abort();
		await assert.rejects(reading, { name: "AbortError" });
		assert.equal(left.locked, false);
	} finally { await right.cancel(); }
});
