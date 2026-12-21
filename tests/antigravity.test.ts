import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { Message, Tool } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { parseAntigravityLine } from "../src/agent/antigravity/cli-events.ts";
import {
	inspectAntigravityInstallation, parseAntigravityStatus, resolveAntigravityBinary,
} from "../src/agent/antigravity/installation.ts";
import { ANTIGRAVITY_MODELS, antigravityModelArg, buildAntigravityModel } from "../src/agent/antigravity/provider.ts";
import { createAntigravityStream } from "../src/agent/antigravity/stream.ts";
import { createMemoryCliSessionStore } from "../src/agent/cli-sessions.ts";

const model = ANTIGRAVITY_MODELS.find((entry) => entry.id === "gemini-4-hydrogen")!;
const user: Message = { role: "user", content: "Explain speed", timestamp: 0 };
const fixture = fileURLToPath(new URL("./fixtures/antigravity/fake-agy.mjs", import.meta.url));

test("locates the standalone installation or an explicit absolute override only", () => {
	const official = "C:\\Local Data\\agy\\bin\\agy.exe";
	const env = { LOCALAPPDATA: "C:\\Local Data", PATH: "C:\\Other" };
	assert.equal(resolveAntigravityBinary(env, "win32", (file) => file === official), official);
	assert.equal(resolveAntigravityBinary({ PATH: env.PATH }, "win32", () => true), null);
	assert.equal(resolveAntigravityBinary(env, "linux", () => true), null);
	assert.equal(resolveAntigravityBinary({ ...env, PRAXIS_ANTIGRAVITY_BIN: "agy.exe" }, "win32", () => true), null);
	const override = "C:\\Alternate\\agy.exe";
	assert.equal(resolveAntigravityBinary({ ...env, PRAXIS_ANTIGRAVITY_BIN: override }, "win32", (file) => file === override), override);
});

test("models probe returns typed states with probe diagnostics", async () => {
	assert.deepEqual(await inspectAntigravityInstallation(() => null), { state: "not-found" });
	assert.deepEqual(await inspectAntigravityInstallation(() => "/fake/agy", async () => { throw new Error("internal"); }), { state: "check-failed", error: "internal" });
	assert.deepEqual(parseAntigravityStatus({ ok: false, stdout: "", stderr: "Authentication required" }), { state: "not-signed-in" });
	assert.deepEqual(parseAntigravityStatus({ ok: false, stdout: "", stderr: "network timeout" }), { state: "check-failed", error: "network timeout" });
	assert.deepEqual(parseAntigravityStatus({ ok: true, stdout: "Fetching…\r\nmodel-high\tModel (High)\r\nvendor/model\t模型（快速）/版本", stderr: "" }),
		{ state: "ready", models: [{ id: "model-high", label: "Model (High)" }, { id: "vendor/model", label: "模型（快速）/版本" }] });
});

test("maps thinking levels to available model slugs", () => {
	assert.equal(antigravityModelArg(model.id, "minimal"), "gemini-4-hydrogen-low");
	assert.equal(antigravityModelArg(model.id, "xhigh"), "gemini-4-hydrogen-xhigh");
	assert.equal(antigravityModelArg("gemini-4-carbon", "xhigh"), "gemini-4-carbon-high");
	assert.equal(antigravityModelArg("gemini-pro-orchestrator-neon", "high"), "gemini-pro-orchestrator-neon");
});

test("parses streamed text, result usage, malformed JSONL lines and error records", () => {
	const malformed = parseAntigravityLine("diagnostic");
	assert.ok(malformed?.type === "malformed" && malformed.line === "diagnostic" && malformed.error.length > 0);
	assert.deepEqual(parseAntigravityLine('{"event":"init"}'), { type: "start" });
	assert.equal(parseAntigravityLine('{"event":"step_update","step_update":{"step_type":"tool","text_delta":"skip"}}'), null);
	assert.deepEqual(parseAntigravityLine('{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"流式"}}'), { type: "text", text: "流式" });
	const error = parseAntigravityLine('{"event":"result","result":{"status":"ERROR","error":"Please log in"}}');
	assert.ok(error?.type === "result" && !error.ok && error.error === "Please log in");
});

test("round-trips two MCP calls without Claude metadata, then finishes the original process", { timeout: 15_000 }, async (t) => {
	let launched = 0;
	let dir = "";
	const stream = createAntigravityStream((args, cwd) => {
		assert.equal(args[args.indexOf("--model") + 1], "gemini-4-hydrogen-low");
		launched++;
		dir = cwd;
		const child = spawn(process.execPath, [fixture], { cwd, detached: process.platform !== "win32" });
		t.after(() => { if (child.exitCode === null) child.kill(); });
		return child;
	});
	const tools: Tool[] = [{ name: "lookup", description: "Look up a value", parameters: { type: "object", properties: { query: { type: "string" } } } }];
	const history: Message[] = [user];
	const ids = new Set<string>();
	const start = () => stream(model, normalizeContext({ systemPrompt: "Use examples.", messages: history, tools }), { reasoning: "low", sessionId: "test" });
	for (const query of ["one", "two"]) {
		const message = await start().result();
		assert.equal(message.stopReason, "toolUse", message.errorMessage);
		const call = message.content.find((part) => part.type === "toolCall");
		assert.ok(call && !ids.has(call.id));
		assert.deepEqual(call.arguments, { query });
		ids.add(call.id);
		history.push(message, {
			role: "toolResult", toolCallId: call.id, toolName: call.name, timestamp: 0, isError: false,
			content: [{ type: "text", text: query.toUpperCase() }],
		});
	}
	const final = start();
	const deltas: string[] = [];
	for await (const event of final) if (event.type === "text_delta") deltas.push(event.delta);
	assert.deepEqual(deltas, ["Final ", "answer."]);
	const answer = await final.result();
	assert.equal(answer.stopReason, "stop");
	assert.equal(answer.usage.totalTokens, 17);
	assert.equal(launched, 1);
	for (let attempt = 0; attempt < 50 && existsSync(dir); attempt++) await sleep(20);
	assert.equal(existsSync(dir), false);
});

test("held settlement allows 90 seconds by default and honors a caller timeout", async (t) => {
	for (const timeoutMs of [undefined, 25]) {
		const stream = createAntigravityStream((_args, cwd) => spawn(process.execPath, [fixture], { cwd, detached: process.platform !== "win32" }));
		const options = { sessionId: "long-lesson" };
		const tools: Tool[] = [{ name: "lookup", description: "lookup", parameters: { type: "object", properties: { query: { type: "string" } } } }];
		const message = await stream(model, normalizeContext({ systemPrompt: "Use examples.", messages: [user], tools }), options).result();
		assert.equal(message.stopReason, "toolUse", message.errorMessage);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const ack = stream.settleHeldTurn(options, { timeoutMs });
		let settled = false;
		void ack.then(() => { settled = true; });
		t.mock.timers.tick((timeoutMs ?? 90_000) - 1);
		await Promise.resolve();
		assert.equal(settled, false);
		t.mock.timers.tick(1);
		await Promise.resolve();
		assert.equal(settled, true);
		assert.equal(await ack, null);
		t.mock.timers.reset();
	}
});

test("a check answered during the prediction ack rebuilds once with both answers and no late cursor overwrite", async () => {
	const store = createMemoryCliSessionStore();
	const tools: Tool[] = [{ name: "lookup", description: "lookup", parameters: { type: "object", properties: { query: { type: "string" } } } }];
	const options = { sessionId: "fast-check" };
	let launches = 0;
	const stream = createAntigravityStream((args, cwd) => {
		if (++launches === 1) return spawn(process.execPath, [fixture], { cwd, detached: process.platform !== "win32" });
		assert.ok(!args.includes("--resume"));
		return spawn(process.execPath, ["-e", `
			let line = "";
			process.stdin.on("data", chunk => line += chunk).on("end", () => {
				console.log(JSON.stringify({ event: "result", result: {
					conversation_id: "rebuilt", status: "SUCCESS", response: JSON.parse(line).message.content,
				}}));
			});
		`], { cwd });
	}, store);
	const history: Message[] = [user];
	const run = () => stream(model, normalizeContext({ systemPrompt: "Use examples.", messages: history, tools }), options).result();
	const prediction = await run();
	const call = prediction.content.find(part => part.type === "toolCall");
	assert.ok(call, prediction.errorMessage);
	const ack = stream.settleHeldTurn(options);
	history.push(prediction,
		{ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "prediction answer" }], timestamp: 1, isError: false },
		{ ...prediction, content: [{ type: "text", text: "prepared explanation" }, { ...call, name: "quiz", id: "check", arguments: { type: "check" } }] },
		{ role: "toolResult", toolCallId: "check", toolName: "quiz", content: [{ type: "text", text: "check answer" }], timestamp: 2, isError: false });
	const next = await run();
	assert.equal(await ack, null);
	assert.equal(next.stopReason, "stop", next.errorMessage);
	assert.match(next.content[0]?.type === "text" ? next.content[0].text : "", /Explain speed.*prediction answer.*prepared explanation.*"check".*check answer/s);
	assert.equal(store.get("antigravity", options.sessionId)?.cliSessionId, "rebuilt");
	assert.equal(launches, 2);
});

test("turn reports no installation and distinguishes a signed-out CLI", async () => {
	const context = normalizeContext({ messages: [user] });
	const missing = await createAntigravityStream(() => null)(model, context).result();
	assert.match(missing.errorMessage ?? "", /not found/);
	const signedOut = await createAntigravityStream((_args, cwd) => spawn(process.execPath, [
		"-e", "console.error('Please log in');process.exitCode=1",
	], { cwd }))(model, context).result();
	assert.equal(signedOut.stopReason, "error");
	assert.match(signedOut.errorMessage ?? "", /Please log in/);
});

test("prediction JSON uses an isolated sandbox without a bridge, teacher prompt or cursor access", async (t) => {
	const store = createMemoryCliSessionStore();
	const calls = [t.mock.method(store, "get"), t.mock.method(store, "set"), t.mock.method(store, "delete")];
	const dirs = new Set<string>();
	const stream = createAntigravityStream((args, cwd) => {
		dirs.add(cwd);
		assert.ok(args.includes("--sandbox"));
		assert.ok(!args.includes("--resume"));
		assert.equal(args[args.indexOf("--agent") + 1], "praxis-predict");
		assert.equal(existsSync(join(cwd, ".agents", "mcp_config.json")), false);
		const agent = readFileSync(join(cwd, ".agents", "agents", "praxis-predict.md"), "utf8");
		assert.match(agent, /excludeDefaultComponents: true\ntools: \[\]\nenable_mcp_tools: false/);
		const settings = JSON.parse(readFileSync(args[args.indexOf("--settings") + 1]!, "utf8"));
		assert.deepEqual(settings.permissions.allow, []);
		assert.ok(settings.permissions.deny.includes("mcp(*/*)"));
		return spawn(process.execPath, ["-e", `
			let line = "";
			process.stdin.on("data", chunk => line += chunk).on("end", () => {
				const text = JSON.parse(line).message.content;
				console.log(JSON.stringify({ event: "result", result: {
					conversation_id: "not-the-teacher", status: "SUCCESS", response: JSON.stringify({ text }),
				}}));
			});
		`], { cwd });
	}, store);
	for (const sessionId of [undefined, "main"]) {
		const reply = await stream(model, normalizeContext({ systemPrompt: "Only JSON", messages: [user], tools: [] }),
			{ sessionId, metadata: { praxisPredictPrep: true } }).result();
		assert.equal(reply.stopReason, "stop", reply.errorMessage);
		assert.equal(reply.content[0]?.type === "text" && JSON.parse(reply.content[0].text).text, "Only JSON\n\nExplain speed");
	}
	assert.equal(dirs.size, 2);
	for (const call of calls) assert.equal(call.mock.callCount(), 0);
});

test("sends an oversized learner message verbatim through stdin", async () => {
	const content = "尺".repeat(61_000) + "tail-of-learner-input";
	const stream = createAntigravityStream((_args, cwd) => spawn(process.execPath, ["-e", `
		const parts = [];
		require("node:readline").createInterface({input: process.stdin}).on("line", line => {
			const frame = JSON.parse(line).message.content;
			parts.push(frame.slice(frame.indexOf("\\n\\n")+2));
			const complete = parts.length > 1 && parts.join("").includes("尺".repeat(61000) + "tail-of-learner-input");
			const result = frame.startsWith("Praxis input part 1/") ? { status: "SUCCESS", response: "READY" }
				: { status: "ERROR", error: complete ? "Provider received full input" : "Input was altered" };
			console.log(JSON.stringify({ event: "result", result }));
		});
	`], { cwd }));
	const result = await stream(model, normalizeContext({ messages: [{ ...user, content }] })).result();
	assert.equal(result.errorMessage, "Provider received full input");
});

test("aborting a running CLI closes it and removes its workspace", { timeout: 10_000 }, async () => {
	let dir = "";
	const controller = new AbortController();
	const stream = createAntigravityStream((_args, cwd) => {
		dir = cwd;
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
			cwd, detached: process.platform !== "win32",
		});
		child.once("spawn", () => controller.abort());
		return child;
	})(model, normalizeContext({ messages: [user] }), { signal: controller.signal });
	assert.equal((await stream.result()).stopReason, "aborted");
	for (let attempt = 0; attempt < 50 && existsSync(dir); attempt++) await sleep(20);
	assert.equal(existsSync(dir), false);
});

test("Antigravity models advertise image input capability for static and dynamic entries", () => {
	for (const entry of ANTIGRAVITY_MODELS) {
		assert.deepEqual(entry.input, ["text", "image"]);
	}
	assert.deepEqual(buildAntigravityModel("gemini-helium").input, ["text", "image"]);
});

test("materializes ImageContent into cwd/images with --add-dir, read_file permission, resume support, and full cleanup", async () => {
	const store = createMemoryCliSessionStore();
	const pngBytes = Buffer.from("89504e470d0a1a0a00000000", "hex");
	const jpgBytes = Buffer.from("ffd8ffe00010", "hex");
	const dirs: string[] = [];
	const seenArgs: string[][] = [];
	const seenAllow: string[][] = [];
	const seenFiles: Array<{ path: string; size: number }> = [];

	const stream = createAntigravityStream((args, cwd) => {
		dirs.push(cwd);
		seenArgs.push([...args]);
		const settings = JSON.parse(readFileSync(args[args.indexOf("--settings") + 1]!, "utf8"));
		seenAllow.push(settings.permissions.allow);
		const addDirIndex = args.indexOf("--add-dir");
		const expectedImagesDir = join(cwd, "images");
		if (addDirIndex >= 0) {
			assert.equal(args[addDirIndex + 1], expectedImagesDir);
		}
		return spawn(process.execPath, ["-e", `
			const fs = require("node:fs");
			let line = "";
			process.stdin.on("data", chunk => line += chunk).on("end", () => {
				const content = JSON.parse(line).message.content;
				const match = content.match(/Call read_file with Path "([^"]+)"/);
				let extra = "no-image";
				if (match) {
					const p = match[1];
					const buf = fs.readFileSync(p);
					extra = p + "::" + buf.toString("hex");
				}
				console.log(JSON.stringify({ event: "result", result: {
					conversation_id: "conv-img", status: "SUCCESS", response: extra,
				}}));
			});
		`], { cwd });
	}, store);

	const options = { sessionId: "vision-session" };
	// Turn 1: text only — must not pass --add-dir or read_file
	const turn1Msg: Message = { role: "user", content: "Hello without image", timestamp: 1 };
	const res1 = await stream(model, normalizeContext({ systemPrompt: "Teach.", messages: [turn1Msg] }), options).result();
	assert.equal(res1.stopReason, "stop", res1.errorMessage);
	assert.equal(res1.content[0]?.type === "text" ? res1.content[0].text : "", "no-image");
	assert.equal(seenArgs[0]!.includes("--add-dir"), false);
	assert.equal(seenAllow[0]!.includes("read_file"), false);

	// Turn 2: --resume delta with an attached PNG image
	const turn2Msg: Message = {
		role: "user",
		content: [
			{ type: "text", text: "What color is this?" },
			{ type: "image", mimeType: "image/png", data: pngBytes.toString("base64") },
		],
		timestamp: 2,
	};
	const res2 = await stream(model, normalizeContext({ systemPrompt: "Teach.", messages: [turn1Msg, res1, turn2Msg] }), options).result();
	assert.equal(res2.stopReason, "stop", res2.errorMessage);
	assert.equal(seenArgs[1]!.includes("--resume"), true);
	assert.equal(seenArgs[1]!.includes("--add-dir"), true);
	assert.equal(seenAllow[1]!.includes("read_file"), true);
	const out2 = res2.content[0]?.type === "text" ? res2.content[0].text : "";
	assert.ok(out2.includes("/images/img-1.png::" + pngBytes.toString("hex")), out2);
	seenFiles.push({ path: out2.split("::")[0]!, size: pngBytes.length });

	// Turn 3: cold start with JPEG image
	const turn3Msg: Message = {
		role: "user",
		content: [
			{ type: "text", text: "Inspect photo" },
			{ type: "image", mimeType: "image/jpeg", data: jpgBytes.toString("base64") },
		],
		timestamp: 3,
	};
	const res3 = await stream(model, normalizeContext({ systemPrompt: "Teach.", messages: [turn3Msg] }), { sessionId: "vision-cold" }).result();
	assert.equal(res3.stopReason, "stop", res3.errorMessage);
	assert.equal(seenArgs[2]!.includes("--add-dir"), true);
	assert.equal(seenAllow[2]!.includes("read_file"), true);
	const out3 = res3.content[0]?.type === "text" ? res3.content[0].text : "";
	assert.ok(out3.includes("/images/img-1.jpg::" + jpgBytes.toString("hex")), out3);

	for (const dir of dirs) {
		for (let attempt = 0; attempt < 50 && existsSync(dir); attempt++) await sleep(20);
		assert.equal(existsSync(dir), false, `expected temp dir ${dir} to be removed`);
	}
	assert.equal(seenFiles.length, 1);
});
