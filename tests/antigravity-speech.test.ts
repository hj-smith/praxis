import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAntigravitySpeechWorker, parseDirectAudioFeedback } from "../src/server/antigravity-speech.ts";

const fakeCli = [
	'const { createInterface } = require("node:readline");',
	'const fs = require("node:fs");',
	'const output = (envelope) => console.log(JSON.stringify(envelope));',
	'createInterface({ input: process.stdin }).on("line", line => {',
	'  const frame = JSON.parse(line);',
	'  if (frame.event !== "user" || frame.message.role !== "user") process.exit(1);',
	'  const prompt = frame.message.content[0].text;',
	'  const Path = JSON.parse(prompt.split("\\n")[1].split("audio: ")[1]);',
	'  if (!fs.existsSync(Path)) process.exit(2);',
	'  if (prompt.includes("unresponsive")) return;',
	'  if (prompt.includes("sign-in")) {',
	'    output({ event: "result", result: { status: "ERROR", error: "not signed in" } });',
	'    return;',
	'  }',
	'  if (!prompt.includes("no-read")) output({ event: "step_update", step_update: { state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { parameters: { Path } } } });',
	'  output({ event: "result", result: { status: "SUCCESS", response: JSON.stringify({ verbatimTranscript: String(process.pid), recast: "", observations: [], chineseTerms: [] }) } });',
	'});',
].join("\n");

function setup(options: { deadline?: number; idle?: number } = {}) {
	const starts: string[] = [];
	const worker = createAntigravitySpeechWorker({
		findBinary: () => process.execPath,
		inspectModels: async () => ({ state: "ready", models: [{ id: "speech-fixture", label: "Speech fixture" }] }),
		timeoutMs: options.deadline ?? 3_000, idleMs: options.idle,
		maxTurns: 2,
		spawnCli(binary, args, cwd) {
			assert.equal(args[args.indexOf("--add-dir") + 1], join(cwd, "audio"));
			assert.ok(!args.includes("--dangerously-skip-permissions"));
			starts.push(cwd);
			return spawn(binary, ["-e", fakeCli], { cwd, detached: process.platform !== "win32", windowsHide: true });
		},
	});
	const analyze = (expected?: string, signal = new AbortController().signal) => worker.analyze({
		audio: new File(["recorded audio"], "answer.webm", { type: "audio/webm" }), lang: "en", expected, signal,
	});
	return { ...worker, analyze, starts };
}

it("keeps verbatim text from fenced JSON and caps feedback at three observations", () => {
	const obs = { category: "grammar", excerpt: "I like learn", detail: "Use ‘like learning’." };
	const payload = { verbatimTranscript: "Um, I like learn 半导体.", recast: "I like learning about semiconductors.",
		chineseTerms: [{ chinese: "半导体", english: "semiconductor" }], observations: [obs, obs, obs, obs] };
	const parsed = parseDirectAudioFeedback("```json\n" + JSON.stringify(payload) + "\n```");
	assert.deepEqual(parsed, { ...payload, observations: [obs, obs, obs] });
	assert.throws(() => parseDirectAudioFeedback('{"verbatimTranscript":"Invented","observations":[],"chineseTerms":[null]}'), { code: "direct_audio_failed" });
});

it("serializes requests on one process, deletes each audio and rotates after the limit", async () => {
	const worker = setup();
	try {
		const first = await worker.analyze();
		assert.deepEqual(await readdir(join(worker.starts[0]!, "audio")), []);
		const [second, third] = await Promise.all([worker.analyze(), worker.analyze()]);
		assert.equal(first.verbatimTranscript, second.verbatimTranscript);
		assert.notEqual(second.verbatimTranscript, third.verbatimTranscript);
		assert.equal(worker.starts.length, 2);
		assert.equal(existsSync(worker.starts[0]!), false);
	} finally {
		await worker.shutdown();
	}
	assert.ok(worker.starts.every((cwd) => !existsSync(cwd)));
});

it("stops a cancelled turn and starts a clean process for the next one", async () => {
	const worker = setup();
	try {
		const controller = new AbortController();
		const stuck = worker.analyze("unresponsive", controller.signal);
		while (worker.starts.length === 0) await delay(5);
		controller.abort();
		await assert.rejects(stuck, { name: "AbortError" });
		await worker.analyze();
		assert.equal(worker.starts.length, 2);
		assert.equal(existsSync(worker.starts[0]!), false);
	} finally {
		await worker.shutdown();
	}
});

it("cleans up timeouts and idle workers", async () => {
	const worker = setup({ deadline: 2_000, idle: 30 });
	try {
		await assert.rejects(worker.analyze("unresponsive"), { name: "TimeoutError" });
		assert.equal(worker.starts.length, 1);
		await worker.analyze();
		assert.equal(worker.starts.length, 2);
		for (let i = 0; i < 30 && existsSync(worker.starts[1]!); i++) await delay(20);
		assert.equal(existsSync(worker.starts[1]!), false);
	} finally {
		await worker.shutdown();
	}
});

it("reports login and refuses a result without a matching file read", async () => {
	const worker = setup();
	try {
		await assert.rejects(worker.analyze("sign-in"), { code: "antigravity_not_signed_in" });
		await assert.rejects(worker.analyze("no-read"), /did not read the recording/);
	} finally {
		await worker.shutdown();
	}
});

it("hot-switches the speech worker immediately when the desired language model changes", async () => {
	let desired = "gemini-helium-medium";
	const launchedModels: string[] = [];
	const dirs: string[] = [];
	const worker = createAntigravitySpeechWorker({
		findBinary: () => process.execPath,
		getConfiguredModel: () => desired,
		inspectModels: async () => ({ state: "ready", models: [{ id: "fallback-model", label: "Fallback" }] }),
		timeoutMs: 3_000,
		maxTurns: 10,
		spawnCli(binary, args, cwd) {
			launchedModels.push(args[args.indexOf("--model") + 1]!);
			dirs.push(cwd);
			return spawn(binary, ["-e", fakeCli], { cwd, detached: process.platform !== "win32", windowsHide: true });
		},
	});
	const analyze = () => worker.analyze({
		audio: new File(["recorded audio"], "answer.webm", { type: "audio/webm" }),
		lang: "en",
		signal: new AbortController().signal,
	});
	try {
		const first = await analyze();
		assert.equal(first.model, "gemini-helium-medium");
		const second = await analyze();
		assert.equal(second.model, "gemini-helium-medium");
		assert.equal(second.verbatimTranscript, first.verbatimTranscript);
		assert.deepEqual(launchedModels, ["gemini-helium-medium"]);

		desired = "gemini-helium-high";
		const third = await analyze();
		assert.equal(third.model, "gemini-helium-high");
		assert.notEqual(third.verbatimTranscript, second.verbatimTranscript);
		assert.deepEqual(launchedModels, ["gemini-helium-medium", "gemini-helium-high"]);
		assert.equal(existsSync(dirs[0]!), false);
	} finally {
		await worker.shutdown();
	}
	assert.ok(dirs.every((cwd) => !existsSync(cwd)));
});
