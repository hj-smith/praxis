import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	createAsyncJobManager,
	parsePortFromArgv,
	resolveSelfPort,
	validateAsyncTarget,
	type AsyncJobExecutionInput,
} from "../src/server/async-jobs.ts";

function makeTempDir(t: test.TestContext): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "praxis-async-jobs-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("async-jobs: validates target path/method and blocks recursion or non-api SSRF", () => {
	assert.deepEqual(validateAsyncTarget("/api/language/translate-batch?x=1", "POST"), {
		ok: true,
		path: "/api/language/translate-batch?x=1",
		method: "POST",
	});
	assert.equal(validateAsyncTarget("/api/async-jobs", "POST").ok, false);
	assert.equal(validateAsyncTarget("/api/async-jobs/job_123", "DELETE").ok, false);
	assert.equal(validateAsyncTarget("/api/device-pair/exchange", "POST").ok, false);
	assert.equal(validateAsyncTarget("https://evil.example/api/x", "POST").ok, false);
	assert.equal(validateAsyncTarget("//evil.example/api/x", "POST").ok, false);
	assert.equal(validateAsyncTarget("/learn/today", "POST").ok, false);
	assert.equal(validateAsyncTarget("/api/health", "GET").ok, false);
});

test("async-jobs: resolves self port from argv, PORT env, and request URL", () => {
	assert.equal(parsePortFromArgv(["node", "next", "start", "-H", "0.0.0.0", "-p", "3011"]), 3011);
	assert.equal(parsePortFromArgv(["node", "next", "--port=4123"]), 4123);
	const req = new Request("https://ring.iepose.cn/api/async-jobs", { method: "POST" });
	assert.equal(resolveSelfPort(req, { PORT: "3055" }, ["node", "server.js"]), 3055);
	assert.equal(resolveSelfPort(req, {}, ["node", "next", "-p", "3000"]), 3000);
	assert.equal(resolveSelfPort(new Request("http://127.0.0.1:3456/api/async-jobs"), {}, ["node"]), 3456);
});

test("async-jobs: submits JSON job with 202, persists to disk, and completes via poll", async (t) => {
	const dir = makeTempDir(t);
	let seen: AsyncJobExecutionInput | undefined;
	const manager = createAsyncJobManager({
		dir: () => dir,
		env: {},
		argv: ["node", "next", "-p", "3000"],
		executor: async (input) => {
			seen = input;
			return {
				httpStatus: 200,
				contentType: "application/json",
				body: { paragraphs: ["译文一"], source: ["原文一"] },
			};
		},
	});

	const submitReq = new Request("http://127.0.0.1:3000/api/async-jobs", {
		method: "POST",
		headers: { "content-type": "application/json", host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" },
		body: JSON.stringify({ method: "POST", path: "/api/language/translate-batch", body: { paragraphs: ["原文一"] } }),
	});
	const submitRes = await manager.submit(submitReq);
	assert.equal(submitRes.status, 202);
	const accepted = await submitRes.json() as { jobId: string; status: string; pollUrl: string };
	assert.equal(accepted.status, "running");
	assert.equal(accepted.pollUrl, `/api/async-jobs/${accepted.jobId}`);

	await manager.waitFor(accepted.jobId);
	assert.equal(seen?.method, "POST");
	assert.equal(seen?.path, "/api/language/translate-batch");
	assert.equal(seen?.port, 3000);
	assert.deepEqual(JSON.parse(seen!.payload!.toString("utf8")), { paragraphs: ["原文一"] });

	const readRes = manager.read(new Request(`http://127.0.0.1:3000/api/async-jobs/${accepted.jobId}`), accepted.jobId);
	assert.equal(readRes.status, 200);
	const settled = await readRes.json() as { status: string; httpStatus: number; body: { paragraphs: string[] } };
	assert.equal(settled.status, "done");
	assert.equal(settled.httpStatus, 200);
	assert.deepEqual(settled.body.paragraphs, ["译文一"]);
});

test("async-jobs: forwards raw multipart payload and supports cancellation", async (t) => {
	const dir = makeTempDir(t);
	let aborted = false;
	let release!: () => void;
	const blocker = new Promise<void>((r) => { release = r; });

	const manager = createAsyncJobManager({
		dir: () => dir,
		env: {},
		argv: ["node", "next", "-p", "3000"],
		executor: async (input) => {
			assert.equal(input.path, "/api/speech/voices/clone");
			assert.match(input.headers["content-type"] ?? "", /multipart\/form-data/);
			assert.ok(input.payload && input.payload.byteLength > 0);
			input.signal.addEventListener("abort", () => { aborted = true; release(); }, { once: true });
			await blocker;
			throw new Error("aborted");
		},
	});

	const submitReq = new Request("http://127.0.0.1:3000/api/async-jobs?path=%2Fapi%2Fspeech%2Fvoices%2Fclone", {
		method: "POST",
		headers: {
			"content-type": "multipart/form-data; boundary=----TestBoundary",
			host: "127.0.0.1:3000",
			origin: "http://127.0.0.1:3000",
		},
		body: "------TestBoundary\r\nContent-Disposition: form-data; name=\"name\"\r\n\r\nVoiceA\r\n------TestBoundary--\r\n",
	});
	const submitRes = await manager.submit(submitReq);
	assert.equal(submitRes.status, 202);
	const { jobId } = await submitRes.json() as { jobId: string };

	const cancelRes = manager.cancel(new Request(`http://127.0.0.1:3000/api/async-jobs/${jobId}`, { method: "DELETE" }), jobId);
	assert.equal(cancelRes.status, 200);
	await manager.waitFor(jobId);
	assert.equal(aborted, true);

	const readRes = manager.read(new Request(`http://127.0.0.1:3000/api/async-jobs/${jobId}`), jobId);
	const state = await readRes.json() as { status: string };
	assert.equal(state.status, "cancelled");
});

test("async-jobs: recovers orphaned running job after server restart and isolates owners", async (t) => {
	const dir = makeTempDir(t);
	const jobId = "job_orphan_restart_001";
	fs.writeFileSync(path.join(dir, `${jobId}.json`), JSON.stringify({
		id: jobId,
		method: "POST",
		path: "/api/missions",
		status: "running",
		createdAt: new Date(Date.now() - 5000).toISOString(),
		updatedAt: new Date(Date.now() - 5000).toISOString(),
		ownerKey: "browser",
	}));

	const manager = createAsyncJobManager({ dir: () => dir, env: {}, argv: ["node"] });

	// Different device token cannot read another owner's job
	const otherRes = manager.read(new Request(`http://127.0.0.1:3000/api/async-jobs/${jobId}`, {
		headers: { authorization: "Bearer another-device-token" },
	}), jobId);
	assert.equal(otherRes.status, 404);

	// Owner reads orphaned job -> transitions cleanly to failed (503) instead of hanging forever
	const ownerRes = manager.read(new Request(`http://127.0.0.1:3000/api/async-jobs/${jobId}`), jobId);
	assert.equal(ownerRes.status, 200);
	const body = await ownerRes.json() as { status: string; httpStatus: number; error: string };
	assert.equal(body.status, "failed");
	assert.equal(body.httpStatus, 503);
	assert.match(body.error, /重启/);
});

test("async-jobs: enforces desktop-access refusal on forbidden target routes", async (t) => {
	const dir = makeTempDir(t);
	const manager = createAsyncJobManager({
		dir: () => dir,
		env: { LH_DESKTOP_SERVER: "1", LH_DESKTOP_API_SECRET: "a".repeat(64) },
		argv: ["node"],
	});

	const unauthReq = new Request("http://127.0.0.1:3000/api/async-jobs", {
		method: "POST",
		headers: { "content-type": "application/json", host: "127.0.0.1:3000" },
		body: JSON.stringify({ method: "POST", path: "/api/keys", body: {} }),
	});
	const res = await manager.submit(unauthReq);
	assert.equal(res.status, 403);
});
