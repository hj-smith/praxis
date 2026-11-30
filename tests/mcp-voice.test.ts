import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { runInNewContext } from "node:vm";
import { VoiceJobs, type VoiceDeps } from "../mcp/voice-jobs.ts";
import { publicBaseUrl, VoiceError, VOICE_TOOL_SCOPES } from "../mcp/voice-capability.ts";
import { handleVoiceRequest } from "../mcp/voice-http.ts";
import { voiceResult, speechDependencies, transcodeAudio } from "../mcp/voice-speech.ts";
import type { SpeechAnalysis } from "../components/speech/types.ts";
import type { LhMessage } from "../src/core/index.ts";
import { pendingQuestion, describeQuestion } from "../mcp/session-text.ts";
import { RECORDING_SCRIPT } from "../mcp/voice-page.ts";

const wav = Buffer.from("RIFF0000WAVEfmt synthetic test bytes");
const analysis: SpeechAnalysis = { transcript: "The weather is nice today.", lang: "en", durationMs: 15000, reference: "expected", scoringMode: "phoneme-gop", words: [], pronunciation: { score: 61, ratedWords: 5, weakWords: [{ w: "weather", score: 50, sounds: ["ð→d"] }], patterns: [{ phone: "ð", heardAs: "d", weak: 3, uses: 4, meanScore: 50, examples: ["weather"] }] }, notes: [] };
const base = "https://example.test:10000";
async function* bytes(value = wav) { yield value; }
const tick = () => new Promise(r => setTimeout(r, 5));
async function terminal(jobs: VoiceJobs, id: string) {
	for (let n = 0; n < 200; n++) { if (["done", "error"].includes(jobs.get(id).status)) return jobs.status(id); await tick(); }
	throw new Error("job did not settle");
}
function fixture(t: TestContext, overrides: Partial<VoiceDeps> = {}, clock?: () => number) {
	const dir = mkdtempSync(path.join(tmpdir(), "lh-voice-test-"));
	let calls = 0;
	const deps: VoiceDeps = { question: async s => ({ id: `q-${s}`, prompt: "Read this", expected: analysis.transcript }), transcode: async (_, output) => { writeFileSync(output, wav); }, analyze: async () => { calls++; return analysis; }, grade: async j => voiceResult(j.analysis!, "得分：8/10。很好。"), ...overrides };
	const jobs = new VoiceJobs(dir, deps, clock);
	t.after(async () => { await jobs.close(); });
	return { dir, deps, jobs, calls: () => calls };
}

test("voice: URL origins and review scope integration", () => {
	assert.throws(() => publicBaseUrl("funnel.test:10000", ""), /LH_PUBLIC_BASE_URL/);
	assert.equal(publicBaseUrl("localhost:10010"), "http://localhost:10010");
	assert.equal(publicBaseUrl(undefined, "http://127.0.0.1:10010"), "http://127.0.0.1:10010");
	assert.equal(publicBaseUrl(undefined, "http://192.168.1.5:10010"), "http://192.168.1.5:10010");
	for (const invalid of ["ftp://remote.test", "https://user@example.test", "https://example.test/path", "https://example.test/?token=secret"]) assert.throws(() => publicBaseUrl(undefined, invalid));
	assert.deepEqual(Object.values(VOICE_TOOL_SCOPES), ["review", "review", "review"]);
});
test("voice: a signed link still accepts audio after the former expiry", async t => {
	let now = 1000; const { jobs } = fixture(t, {}, () => now);
	const p = await jobs.prepare({ session_id: "one" }, base); const token = p.record_url.split("/").pop()!;
	now += 30 * 86_400_000;
	const job = jobs.capability(token);
	assert.equal(job.status, "waiting_for_audio");
	assert.equal((await jobs.upload(job, bytes())).job_id, p.job_id);
	assert.equal((await terminal(jobs, p.job_id)).status, "done");
});
test("voice: forged, wrong-job, malformed and unknown capabilities are rejected", async t => {
	const { jobs } = fixture(t); const a = await jobs.prepare({ session_id: "a" }, base); const b = await jobs.prepare({ session_id: "b" }, base);
	const token = a.record_url.split("/").pop()!;
	assert.throws(() => jobs.capability(`${b.job_id}.${token.split(".")[1]}`), /无效/);
	assert.throws(() => jobs.capability(token.slice(0, -1) + (token.endsWith("A") ? "B" : "A")), /无效/);
	assert.throws(() => jobs.capability("../anything"), /无效/);
	assert.throws(() => jobs.get("unknown"), /找不到/);
});
test("voice: each upload gets its own recording, with metadata updates during analysis", async t => {
	let release!: () => void;
	const gate = new Promise<void>(resolve => { release = resolve; });
	let calls = 0;
	const { jobs, dir } = fixture(t, { analyze: async () => { await gate; return { ...analysis, transcript: `Recording ${++calls}` }; } });
	const p = await jobs.prepare({ session_id: "s" }, base);
	assert.equal((await jobs.prepare({ session_id: "s" }, base)).job_id, p.job_id);
	const first = await jobs.upload(jobs.get(p.job_id), bytes());
	let second: typeof first;
	try {
		assert.equal(jobs.get(first.job_id).status, "running");
		second = await jobs.upload(jobs.get(p.job_id), bytes());
		const revised = await jobs.submit({ session_id: "s", audio_ref: first.job_id, expected_text: "corrected", stated_confidence: 80 }, base);
		assert.equal(revised.job_id, first.job_id);
		assert.equal(jobs.get(first.job_id).expected_text, "corrected");
		assert.equal(jobs.get(first.job_id).stated_confidence, 80);
	} finally { release(); }
	assert.notEqual(first.job_id, second.job_id);
	for (const [index, id] of [first.job_id, second.job_id].entries()) {
		assert.equal((await terminal(jobs, id)).result?.transcript, `Recording ${index + 1}`);
		assert.ok(existsSync(path.join(dir, `${id}.json`)));
		assert.ok(!existsSync(path.join(dir, `${id}.audio`)));
	}
	await assert.rejects(jobs.submit({ session_id: "other", audio_ref: p.audio_ref }, base), /another session/);
});
test("voice: base64 uses service transcript and stated confidence; validates input", async t => {
	let confidence; const { jobs } = fixture(t, { grade: async j => { confidence = j.stated_confidence; return voiceResult(j.analysis!, "Score: 9/10"); } });
	const p = await jobs.submit({ session_id: "s", audio_base64: Buffer.alloc(1024 * 1024 + 1).toString("base64"), client_transcript: "INVENTED", stated_confidence: 70, wait: true }, base);
	assert.equal(p.status, "done"); assert.equal(p.result?.transcript, analysis.transcript); assert.equal(confidence, 70);
	for (const args of [{ audio_base64: "%%%" }, {}, { audio_ref: p.job_id, audio_base64: "AAAA" }]) await assert.rejects(jobs.submit({ session_id: "s", ...args }, base));
});
test("voice: model concurrency is one; lifecycle exposes queued/running/done", async t => {
	let inFlight = 0, peak = 0;
	const { jobs } = fixture(t, { analyze: async () => { peak = Math.max(peak, ++inFlight); await new Promise(r => setTimeout(r, 25)); inFlight--; return analysis; } });
	const a = await jobs.prepare({ session_id: "a" }, base), b = await jobs.prepare({ session_id: "b" }, base);
	assert.equal(jobs.status(a.job_id).status, "waiting_for_audio");
	await jobs.upload(jobs.get(a.job_id), bytes()); await jobs.upload(jobs.get(b.job_id), bytes());
	assert.equal(jobs.status(b.job_id).status, "queued"); assert.equal(jobs.status(a.job_id).status, "running");
	await terminal(jobs, b.job_id); assert.equal(peak, 1);
});
test("voice: offline speech service yields a clear persistent error", async t => {
	const deps = speechDependencies({ getChat: async () => { throw new Error("offline"); }, request: async () => { throw new Error("offline"); } });
	const { jobs } = fixture(t, { analyze: deps.analyze }); const p = await jobs.prepare({ session_id: "s" }, base);
	await jobs.upload(jobs.get(p.job_id), bytes()); const status = await terminal(jobs, p.job_id);
	assert.equal(status.status, "error"); assert.equal(status.error?.code, "speech_unavailable"); assert.match(status.error!.message, /lh-speech/);
});
test("voice: persistence survives restart, resumes analysis checkpoint without repeating ASR", async t => {
	const dir = mkdtempSync(path.join(tmpdir(), "lh-voice-restart-")); let calls = 0;
	const deps: VoiceDeps = { question: async () => ({ id: "q", prompt: "read" }), transcode: async () => {}, analyze: async () => { calls++; return analysis; }, grade: async j => voiceResult(j.analysis!, "Score: 7/10") };
	let jobs = new VoiceJobs(dir, deps); const p = await jobs.prepare({ session_id: "s" }, base); const token = p.record_url.split("/").pop()!;
	await jobs.close();
	const file = path.join(dir, `${p.job_id}.json`); const record = JSON.parse(readFileSync(file, "utf8"));
	writeFileSync(file, JSON.stringify({ ...record, status: "running", used_at: Date.now(), analysis }));
	jobs = new VoiceJobs(dir, deps); t.after(() => jobs.close());
	await terminal(jobs, p.job_id); assert.equal(calls, 0); assert.equal(jobs.capability(token).status, "done");
	assert.throws(() => new VoiceJobs(dir, deps), /already owned/);
});
test("voice: interrupted upload becomes an explicit error after restart", async t => {
	const dir = mkdtempSync(path.join(tmpdir(), "lh-voice-interrupted-"));
	const deps: VoiceDeps = { question: async () => ({ id: "q", prompt: "read" }), transcode: async () => {}, analyze: async () => analysis, grade: async j => voiceResult(j.analysis!, "") };
	let jobs = new VoiceJobs(dir, deps); const p = await jobs.prepare({ session_id: "s" }, base); const j = jobs.get(p.job_id); await jobs.close();
	writeFileSync(path.join(dir, `${j.id}.json`), JSON.stringify({ ...j, used_at: Date.now(), receiving: true }));
	jobs = new VoiceJobs(dir, deps); t.after(() => jobs.close()); assert.equal(jobs.status(j.id).error?.code, "upload_interrupted");
});

test("voice: HTTP page CSP, escaping, token redaction, capability and Bearer uploads", async t => {
	const { jobs } = fixture(t); const secret = "temporary-test-credential-never-in-urls";
	const server = createServer((req, res) => { void handleVoiceRequest(req, res, new URL(req.url!, base).pathname, jobs, () => req.headers.authorization === `Bearer ${secret}`); });
	server.listen(0, "127.0.0.1"); await once(server, "listening"); t.after(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
	const local = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
	const p = await jobs.prepare({ session_id: "s", prompt_text: "<script>alert(1)</script>" }, local);
	assert.ok(!JSON.stringify(p).includes(secret));
	const res = await fetch(p.record_url); const html = await res.text();
	assert.match(res.headers.get("content-type")!, /text\/html; charset=utf-8/); assert.match(res.headers.get("content-security-policy")!, /default-src 'none'; script-src 'nonce-/);
	assert.ok(!html.includes("<script>alert(1)</script>")); assert.match(html, /&lt;script&gt;/); assert.ok(!html.includes(secret)); assert.match(html, /audio\/webm;codecs=opus/); assert.match(html, /audio\/mp4/);
	const uploaded = [];
	for (let i = 0; i < 2; i++) {
		const response = await fetch(p.upload_url, { method: "POST", body: wav });
		assert.equal(response.status, 202);
		uploaded.push((await response.json()).job_id);
	}
	assert.notEqual(uploaded[0], uploaded[1]);
	for (const id of uploaded) assert.equal((await terminal(jobs, id)).status, "done");
	const b = await jobs.prepare({ session_id: "bearer" }, local);
	assert.equal((await fetch(`${local}/audio-jobs/${b.job_id}/upload`, { method: "POST", body: wav })).status, 401);
	assert.equal((await fetch(`${local}/audio-jobs/${b.job_id}/upload`, { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: wav })).status, 202);
	const c = await jobs.prepare({ session_id: "multipart" }, local);
	assert.equal((await fetch(c.upload_url, { method: "POST", headers: { "Content-Type": "multipart/form-data" }, body: wav })).status, 415);
	const status = await (await fetch(p.record_url + "/status")).json();
	assert.equal(status.job_id, uploaded[1]);
	assert.equal(status.upload_used, true);
});

test("voice: summary uses teacher grade, never acoustic score, and exactly one tip", () => {
	assert.match(voiceResult(analysis, "得分：8/10。很好。").spoken_summary, /^本次得分 8\/10。优先练习/);
	const r = voiceResult(analysis, "Good work."); assert.equal(r.grading.score, null); assert.equal(r.pronunciation.acoustic_score, 61); assert.equal(r.pronunciation.calibrated, false); assert.match(r.spoken_summary, /未提供数字评分/);
});

test("voice: shared desktop grading submits service transcript and replays landed answers safely", async () => {
	const posed = [{ role: "assistant", id: "a", content: [{ type: "toolCall", id: "q", name: "probe", arguments: { question: "Read", answerType: "spoken", expected: analysis.transcript, referenceAnswer: "Say the sentence", explanation: "e", correctAnswer: "x" } }], timestamp: 1 }] as unknown as LhMessage[];
	let messages = posed; let submissions = 0;
	const deps = speechDependencies({ getChat: async () => ({ messages, turnInFlight: false }), request: async (_, init) => {
		const body = JSON.parse(init!.body as string); submissions++;
		assert.equal(body.input.answer.spoken.via, "speech"); assert.equal(body.input.answer.spoken.transcript, analysis.transcript);
		messages = [...messages, { id: "result", role: "toolResult", toolName: "probe", toolCallId: "q", details: body.input.answer, content: [] }, { id: "teacher", role: "assistant", content: [{ type: "text", text: "Score: 8/10. Good." }] }] as unknown as LhMessage[];
		return Response.json({ ok: true });
	} });
	const job = { id: "j", session_id: "s", question_id: "q", prompt_text: "Read", lang: "en", created_at: 0, expires_at: 1, status: "running" as const, analysis };
	await deps.grade(job, () => {}, new AbortController().signal);
	const result = await deps.grade(job, () => {}, new AbortController().signal); assert.equal(result?.grading.score, 8);
	await deps.grade(job, () => {}, new AbortController().signal); assert.equal(submissions, 1);
	assert.match(describeQuestion(pendingQuestion(posed)!), /prepare_audio_upload/);
	await assert.rejects(deps.grade({ ...job, question_id: "other", post_acknowledged: false }, () => {}, new AbortController().signal), /题目已更换/);
});

test("voice: recording feature detection handles Opus, Safari MP4, unsupported browsers and permission denial", async () => {
	for (const mode of ["opus", "mp4", "unsupported", "denied"] as const) {
		const elements = new Map<string, { textContent: string; disabled: boolean; hidden: boolean; value: string; listeners: Record<string, () => Promise<void>>; removeAttribute: () => void; addEventListener: (name: string, fn: () => Promise<void>) => void; focus: () => void }>();
		const element = (id: string) => {
			if (!elements.has(id)) elements.set(id, { textContent: "", disabled: false, hidden: false, value: "", listeners: {}, removeAttribute() {}, addEventListener(name, fn) { this.listeners[name] = fn; }, focus() {} });
			return elements.get(id)!;
		};
		let chosen: string | undefined; let stopped = false; const gestures: string[] = [];
		class AudioContextMock {
			constructor() { gestures.push("context"); }
			resume() { gestures.push("resume"); return new Promise<void>(() => {}); }
			close() { return Promise.resolve(); }
			createAnalyser() { throw new Error("Optional meter unavailable"); }
		}
		class Recorder {
			static isTypeSupported(type: string) { return mode === "mp4" ? type === "audio/mp4" : type.includes("opus"); }
			state = "inactive"; mimeType: string; onstop?: () => void;
			constructor(_stream: unknown, options?: {mimeType: string}) { chosen = options?.mimeType; this.mimeType = chosen ?? "audio/mp4"; }
			start() { this.state = "recording"; }
			stop() { this.state = "inactive"; this.onstop?.(); }
		}
		const context = { document: { getElementById: element }, location: { pathname: "/r/test.token" }, navigator: { mediaDevices: { getUserMedia: async () => { gestures.push("microphone"); if (mode === "denied") throw Object.assign(new Error("denied"), {name: "NotAllowedError"}); return { getTracks: () => [{ stop: () => { stopped = true; } }] }; } } }, window: { AudioContext: AudioContextMock, addEventListener() {} }, MediaRecorder: mode === "unsupported" ? undefined : Recorder, performance, Blob, URL, fetch: async () => ({ ok: true, json: async () => ({status: "waiting_for_audio", upload_used: false}) }), setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {}, cancelAnimationFrame() {} };
		runInNewContext(RECORDING_SCRIPT, context); await tick();
		await element("record").listeners.click!();
		if (mode === "unsupported") assert.match(element("status").textContent, /不支持直接录音/);
		else if (mode === "denied") { assert.match(element("status").textContent, /权限被拒绝/); await element("record").listeners.click!(); assert.equal(gestures.filter(g=>g==="microphone").length,2,"finally resets busy after permission rejection"); }
		else { assert.equal(chosen, mode === "mp4" ? "audio/mp4" : "audio/webm;codecs=opus"); assert.equal(element("record").textContent, "停止"); await element("record").listeners.click!(); assert.equal(stopped, true); }
		if (mode !== "unsupported") assert.deepEqual(gestures.slice(0,3),["context","resume","microphone"],"AudioContext is unlocked synchronously and resume is not awaited");
	}
});

test("voice page: a 15-minute recording and a 60 MiB file upload through one old link, with interruption recovery", async t => {
	let now = 1000;
	const byteCounts: number[] = [];
	const { jobs } = fixture(t, { transcode: async (input, output) => { byteCounts.push(statSync(input).size); writeFileSync(output, wav); } }, () => now);
	const server = createServer((req, res) => { void handleVoiceRequest(req, res, new URL(req.url!, base).pathname, jobs, () => false); });
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
	const local = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const link = await jobs.prepare({ session_id: "phone-page" }, local);
	now += 30 * 86_400_000;
	const page = await fetch(link.record_url);
	assert.equal(page.status, 200);
	const html = await page.text();
	assert.match(html, /收到后通常约 20 秒出结果。录音越长，出结果越久。/);
	assert.doesNotMatch(html, /最长 600 秒|最大 25 MB/);
	const script = html.match(/<script nonce="[^"]+">([\s\S]+)<\/script>/)![1]!;
	const pathname = new URL(link.record_url).pathname;
	const status = async () => (await fetch(link.record_url + "/status")).json();
	const dropped: number[] = [];
	let stored: unknown, interrupted = false;

	async function openPage() {
		let elapsed = 0, onTimer: (() => void) | undefined, afterInitialPoll!: () => void;
		let instance: Recorder;
		const initialPoll = new Promise<void>(resolve => { afterInitialPoll = resolve; });
		const elements = new Map<string, { textContent: string; disabled: boolean; hidden: boolean; value: string; files?: Blob[]; listeners: Record<string, () => Promise<void>>; removeAttribute: () => void; addEventListener: (name: string, fn: () => Promise<void>) => void; focus: () => void }>();
		function element(id: string) {
			if (!elements.has(id)) elements.set(id, { textContent: "", disabled: false, hidden: false, value: "", listeners: {}, removeAttribute() {}, addEventListener(name, fn) { this.listeners[name] = fn; }, focus() {} });
			return elements.get(id)!;
		}
		class Recorder {
			state = "inactive";
			mimeType = "audio/mp4";
			ondataavailable?: (event: { data: Blob }) => void;
			onstop?: () => void;
			constructor() { instance = this; }
			start() { this.state = "recording"; }
			stop() { this.state = "inactive"; this.onstop?.(); }
		}
		const indexedDB = { open() {
			const request = { onsuccess() {}, result: { transaction() {
				const tx = { oncomplete() {}, objectStore: () => ({
					get: () => ({ result: stored }),
					put(value: unknown) { stored = value; return {}; },
					delete() { stored = undefined; return {}; },
				}) };
				queueMicrotask(() => tx.oncomplete());
				return tx;
			} } };
			queueMicrotask(() => request.onsuccess());
			return request;
		} };
		runInNewContext(script, {
			document: { getElementById: element }, location: { pathname }, indexedDB,
			navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } }, window: { addEventListener() {} },
			MediaRecorder: Recorder, performance: { now: () => elapsed }, Blob, URL,
			setTimeout: () => 1, clearTimeout() {}, setInterval: (fn: () => void) => { onTimer = fn; return 1; }, clearInterval() {}, cancelAnimationFrame() {},
			fetch: async (route: string, init: RequestInit) => {
				const response = await fetch(local + route, init);
				if (route.endsWith("/status")) afterInitialPoll();
				if (interrupted && init.method === "POST") {
					dropped.push((await response.json()).upload_offset);
					interrupted = false;
					throw new Error("connection reset after the server received the first chunk");
				}
				return response;
			},
		});
		await initialPoll;
		return { element, recorder: () => instance, elapse(ms: number) { elapsed = ms; onTimer!(); } };
	}

	let browser = await openPage();
	await browser.element("record").listeners.click!();
	const recorder = browser.recorder();
	const captured = new Blob([Buffer.alloc(26 * 1024 * 1024)]);
	recorder.ondataavailable!({ data: captured });
	browser.elapse(15 * 60_000);
	assert.equal(browser.element("timer").textContent, "15:00");
	assert.equal(recorder.state, "recording");
	await browser.element("record").listeners.click!();
	assert.equal(browser.element("send").disabled, false);
	await browser.element("send").listeners.click!();
	const first = await status();
	assert.equal(first.upload_total, captured.size);
	assert.equal((await terminal(jobs, first.job_id)).result?.transcript, analysis.transcript);
	assert.equal(browser.element("record").disabled, false);
	assert.equal(browser.element("file").disabled, false);

	const second = new Blob([Buffer.alloc(60 * 1024 * 1024)], { type: "audio/mpeg" });
	browser.element("file").files = [second];
	await browser.element("file").listeners.change!();
	assert.equal(browser.element("send").disabled, false);
	interrupted = true;
	await browser.element("send").listeners.click!();
	assert.deepEqual(dropped, [256 * 1024]);
	const partial = await status();
	assert.notEqual(partial.job_id, first.job_id);
	assert.equal(partial.upload_used, false);
	assert.ok(stored);
	browser = await openPage();
	await browser.element("send").listeners.click!();
	const latest = await status();
	assert.equal(latest.job_id, partial.job_id);
	assert.equal(latest.upload_total, second.size);
	assert.equal((await terminal(jobs, latest.job_id)).result?.transcript, analysis.transcript);
	assert.deepEqual(byteCounts, [captured.size, second.size]);
	assert.equal(stored, undefined);
	assert.equal(browser.element("record").disabled, false);
});

test("voice: queued raw audio resumes after restart and offline LearnHarness fails clearly", async t => {
	const { deps, dir } = fixture(t); // Independent directory for the restart fixture below.
	const restartDir = mkdtempSync(path.join(tmpdir(), "lh-voice-queued-"));
	let jobs = new VoiceJobs(restartDir, deps); const p = await jobs.prepare({session_id: "s"}, base); await jobs.close();
	const file = path.join(restartDir, `${p.job_id}.json`); const j = JSON.parse(readFileSync(file, "utf8"));
	writeFileSync(file, JSON.stringify({...j,status:"queued",used_at:Date.now()})); writeFileSync(path.join(restartDir,`${p.job_id}.audio`),wav);
	jobs = new VoiceJobs(restartDir,deps); t.after(()=>jobs.close()); assert.equal((await terminal(jobs,p.job_id)).status,"done");
	const offline = speechDependencies({getChat:async()=>{throw new Error("offline")},request:async()=>{throw new Error("offline")}});
	await assert.rejects(offline.question("s"), (e: unknown)=>e instanceof VoiceError && e.code === "learnharness_offline");
});

test("voice: HTTP accepts a streamed upload larger than 25 MiB", async t => {
	const { jobs } = fixture(t);
	const server = createServer((req,res)=>{void handleVoiceRequest(req,res,new URL(req.url!,base).pathname,jobs,()=>false)});
	server.listen(0,"127.0.0.1"); await once(server,"listening");
	t.after(()=>new Promise<void>(r=>{server.closeAllConnections();server.close(()=>r())}));
	const local=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
	const p=await jobs.prepare({session_id:"s"},local);
	const response=await fetch(p.upload_url,{method:"POST",body:(async function*(){for(let i=0;i<40;i++)yield Buffer.alloc(1024*1024)})(),duplex:"half"} as unknown as RequestInit);
	assert.equal(response.status,202);
	assert.equal((await response.json()).upload_offset, 40 * 1024 * 1024);
	assert.equal((await terminal(jobs, p.job_id)).status, "done");
});


test("voice: interrupted resumable upload preserves offset across restart and only queues complete audio", async t => {
	const { dir, deps, jobs } = fixture(t);
	const p = await jobs.prepare({session_id: "resume"}, base);
	const payload = Buffer.concat([wav, Buffer.alloc(300_000)]);
	await assert.rejects(jobs.uploadChunk(jobs.get(p.job_id), (async function* () { yield payload.subarray(0, 12345); throw new Error("connection reset"); })(), 0, payload.length));
	assert.equal(jobs.status(p.job_id).upload_offset, 12345);
	assert.equal(jobs.status(p.job_id).upload_used, false);
	await jobs.close();
	const restarted = new VoiceJobs(dir, deps); t.after(() => restarted.close());
	assert.equal(restarted.status(p.job_id).upload_offset, 12345);
	await assert.rejects(restarted.uploadChunk(restarted.get(p.job_id), bytes(), 0, payload.length), e => e instanceof VoiceError && e.code === "offset_mismatch");
	let offset = 12345;
	while (offset < payload.length) {
		const part = payload.subarray(offset, offset + 256 * 1024);
		const status = await restarted.uploadChunk(restarted.get(p.job_id), bytes(part), offset, payload.length);
		offset += part.length; assert.equal(status.upload_offset, offset);
	}
	assert.equal((await terminal(restarted, p.job_id)).status, "done");
	const another = await restarted.uploadChunk(restarted.get(p.job_id), bytes(payload), 0, payload.length);
	assert.notEqual(another.job_id, p.job_id);
	assert.equal((await terminal(restarted, another.job_id)).status, "done");
});
