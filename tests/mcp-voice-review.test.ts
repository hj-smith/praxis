import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { connect } from "node:net";
import { once } from "node:events";
import { execFileSync, spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import { pathToFileURL } from "node:url";
import { createHmac } from "node:crypto";
import { VoiceJobs, startVoiceJobs, type VoiceDeps, type VoiceJob } from "../mcp/voice-jobs.ts";
import { CAPABILITY_AUTH_ROUTES, BEARER_AUDIO_UPLOAD_ROUTE, VOICE_TOOL_SCOPES, publicBaseUrl, VoiceError, verifyCapability } from "../mcp/voice-capability.ts";
import { handleVoiceRequest } from "../mcp/voice-http.ts";
import { transcodeAudio, speechDependencies, voiceResult } from "../mcp/voice-speech.ts";
import type { SpeechAnalysis } from "../components/speech/types.ts";
import type { LhMessage } from "../src/core/index.ts";
import { RECORDING_SCRIPT, recordingPage } from "../mcp/voice-page.ts";

const analysis: SpeechAnalysis = { transcript: "Hello world", lang: "en", durationMs: 1000, reference: "expected", scoringMode: "phoneme-gop", words: [], pronunciation: null, notes: [] };
const base = "http://127.0.0.1";
const pause = (ms = 5) => new Promise(r => setTimeout(r, ms));
async function until(check: () => boolean) { for (let i = 0; i < 300; i++) { if (check()) return; await pause(); } throw new Error("Timed out waiting for condition"); }
function directory() { return fs.mkdtempSync(path.join(tmpdir(), "lh-voice-review-")); }
function wav(seconds = 1) {
	const pcm = Buffer.alloc(Math.round(seconds * 16000) * 2);
	for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(1000 * Math.sin(i * Math.PI * 440 / 8000)), i * 2);
	const header = Buffer.alloc(44); header.write("RIFF"); header.writeUInt32LE(pcm.length + 36, 4); header.write("WAVEfmt ", 8); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(16000, 24); header.writeUInt32LE(32000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
	return Buffer.concat([header, pcm]);
}
function dependencies(overrides: Partial<VoiceDeps> = {}): VoiceDeps {
	return { question: async () => ({ id: "question", prompt: "Say hello" }), transcode: async (_, out) => { fs.writeFileSync(out, wav()); }, analyze: async () => analysis, grade: async j => voiceResult(j.analysis!, "Score: 8/10"), ...overrides };
}
function setup(t: TestContext, deps = dependencies(), clock?: () => number) {
	const dir = directory(); const jobs = new VoiceJobs(dir, deps, clock); t.after(() => jobs.close()); return { jobs, dir };
}
async function* audio() { yield wav(); }

test("voice review: worker.lock is neither created nor consulted", async () => {
	const dir = directory(), lock = path.join(dir, "worker.lock");
	await new VoiceJobs(dir, dependencies()).close();
	assert.equal(fs.existsSync(lock), false);
	fs.mkdirSync(lock);
	const jobs = new VoiceJobs(dir, dependencies());
	assert.ok((await jobs.prepare({ session_id: "s" }, base)).job_id);
	await jobs.close();
	assert.ok(fs.statSync(lock).isDirectory());
});
test("voice review: corrupt records are quarantined while valid records recover", async t => {
	const dir = directory(); let jobs = new VoiceJobs(dir, dependencies());
	const p = await jobs.prepare({session_id:"s"},base); await jobs.close();
	const broken = "b".repeat(32) + ".json"; fs.writeFileSync(path.join(dir, broken), "{broken json");
	jobs = new VoiceJobs(dir, dependencies()); t.after(() => jobs.close());
	assert.equal(jobs.get(p.job_id).status,"waiting_for_audio"); assert.equal(fs.existsSync(path.join(dir,broken)),false);
	assert.ok(fs.readdirSync(dir).some(f=>f.startsWith(broken+".corrupt-")));
});
test("voice review: unrecoverable voice startup errors disable voice without throwing", async () => {
	const dir=directory(),messages:string[]=[];fs.writeFileSync(path.join(dir,"capability.key"),"invalid test key");
	const service=startVoiceJobs(dir,dependencies(),m=>messages.push(m));
	const reason = "Invalid voice capability key; restore the voice data directory.";
	assert.throws(() => service.status("j"), e => e instanceof VoiceError && e.code === "voice_unavailable" && e.httpStatus === 503 && e.message === reason);
	await assert.rejects(service.prepare({session_id:"s"}, base), { message: reason });
	await service.close();
	assert.deepEqual(messages, ["MCP startVoiceJobs Error"]);
});
test("voice review: old expired jobs and completed results survive restart", async t => {
	const dir = directory();
	let jobs = new VoiceJobs(dir, dependencies(), () => 1000);
	const old = await jobs.prepare({ session_id: "old" }, base);
	const complete = await jobs.prepare({ session_id: "complete" }, base);
	await jobs.upload(jobs.get(complete.job_id), audio());
	await until(() => jobs.get(complete.job_id).status === "done");
	await jobs.close();
	const file = path.join(dir, `${old.job_id}.json`);
	fs.writeFileSync(file, JSON.stringify({ ...jobs.get(old.job_id), status: "expired", format: "mp4", expires_at: 2000 }));
	jobs = new VoiceJobs(dir, dependencies(), () => 100 * 86_400_000);
	t.after(() => jobs.close());
	const root = jobs.capability(old.record_url.split("/").at(-1)!);
	assert.equal(root.status, "waiting_for_audio");
	assert.equal(jobs.status(complete.job_id).result?.transcript, analysis.transcript);
	await jobs.upload(root, audio());
	await until(() => jobs.get(root.id).status === "done");
	assert.ok(fs.existsSync(file));
});
test("voice review: pure and bound HMAC checks do not require any job lookup", async t => {
	const secret=Buffer.alloc(32,7),id="a".repeat(32),token=id+"."+createHmac("sha256",secret).update("voice:"+id).digest("base64url");
	assert.equal(verifyCapability(token,secret),true);
	assert.equal(verifyCapability(token,Buffer.alloc(32,8)),false);
	for(const forged of ["x.y",token.replace(/^a/,"b"),token+"x","../file"])assert.equal(verifyCapability(forged,secret),false);
	const {jobs}=setup(t);const p=await jobs.prepare({session_id:"s"},base),cap=p.record_url.split("/").pop()!;
	jobs.get=()=>{throw new Error("HMAC verification must not look up a job")};
	assert.equal(jobs.verifyCapability(cap),true);assert.equal(jobs.verifyCapability("bad.token"),false);
});
test("voice review: fail removes both raw and converted audio immediately", async t => {
	const {jobs,dir}=setup(t,dependencies({analyze:async()=>{throw new VoiceError("speech_unavailable","offline")}}));
	const p=await jobs.prepare({session_id:"s"},base); await jobs.upload(jobs.get(p.job_id),audio());
	await until(()=>jobs.get(p.job_id).status==="error");
	for(const ext of ["audio","wav"]) assert.equal(fs.existsSync(path.join(dir,`${p.job_id}.${ext}`)),false);
});
test("voice review: capability exemptions never include Bearer job-ID uploads", () => {
	const token="a".repeat(32)+"."+"b".repeat(43), id="a".repeat(32);
	const exempt=(method:string,p:string)=>CAPABILITY_AUTH_ROUTES.some(r=>r.method===method&&r.pattern.test(p));
	for(const p of [`/r/${token}`,`/r/${token}/status`]) assert.ok(exempt("GET",p));
	assert.ok(exempt("POST",`/upload/${token}`));
	for(const p of [`/upload/${id}`,`/audio-jobs/${id}/upload`,`/upload/${id}.x`,`/upload/x.y`]) assert.equal(exempt("POST",p),false);
	assert.ok(BEARER_AUDIO_UPLOAD_ROUTE.pattern.test(`/audio-jobs/${id}/upload`)); assert.equal(BEARER_AUDIO_UPLOAD_ROUTE.scope,"review"); assert.deepEqual(Object.values(VOICE_TOOL_SCOPES),["review","review","review"]);
});
test("voice review: Host cannot choose a non-loopback recording origin", () => {
	assert.throws(()=>publicBaseUrl("attacker.example",""),/LH_PUBLIC_BASE_URL/);
	assert.throws(()=>publicBaseUrl("localhost.attacker.example",""),/LH_PUBLIC_BASE_URL/);
	assert.equal(publicBaseUrl("127.0.0.1:10010",undefined),"http://127.0.0.1:10010");
	assert.equal(publicBaseUrl("attacker.example","https://trusted.example"),"https://trusted.example");
});

const posed = [{ role: "assistant", id: "a", content: [{ type: "toolCall", id: "question", name: "probe", arguments: { question: "Say hello", answerType: "spoken", expected: "Hello world", referenceAnswer: "Say hello", explanation: "e", correctAnswer: "x" } }], timestamp: 1 }] as unknown as LhMessage[];
const landed = {id:"answer",role:"toolResult",toolName:"probe",toolCallId:"question",details:{spoken:{via:"speech",transcript:"Hello world"}},content:[]} as unknown as LhMessage;
const teacher = {id:"teacher",role:"assistant",content:[{type:"text",text:"Score: 8/10. Good."}]} as unknown as LhMessage;
function job(): VoiceJob { return {id:"j",session_id:"s",question_id:"question",prompt_text:"hello",lang:"en",created_at:0,expires_at:600000,status:"running",analysis}; }
test("voice review: grading observes delayed registration and survives beyond 180 seconds", async () => {
	let now=0, submissions=0, messages=posed, busy=false;
	const deps=speechDependencies({getChat:async()=>({messages,turnInFlight:busy}),request:async()=>{submissions++;return Response.json({ok:true})}},{now:()=>now,gradingTimeoutMs:600000});
	const j=job(), signal=new AbortController().signal;
	assert.equal(await deps.grade(j,()=>{},signal),undefined); // POST acknowledged, not yet registered
	now=200000; assert.equal(await deps.grade(j,()=>{},signal),undefined); assert.equal(submissions,1);
	messages=[...posed,landed]; assert.equal(await deps.grade(j,()=>{},signal),undefined); // toolResult alone is insufficient
	busy=true; assert.equal(await deps.grade(j,()=>{},signal),undefined); assert.equal(j.turn_observed,true);
	busy=false; messages=[...messages,teacher]; const result=await deps.grade(j,()=>{},signal);
	assert.equal(result?.grading.score,8); assert.equal(submissions,1);
});
test("voice review: eventual grading timeout returns saved partial teacher feedback", async () => {
	let now=0; const j=job(); const messages=[...posed,landed,teacher];
	const deps=speechDependencies({getChat:async()=>({messages,turnInFlight:true}),request:async()=>Response.json({ok:true})},{now:()=>now,gradingTimeoutMs:100});
	assert.equal(await deps.grade(j,()=>{},new AbortController().signal),undefined);
	now=101; const result=await deps.grade(j,()=>{},new AbortController().signal);
	assert.equal(result?.grading.score,8); assert.ok(result?.pronunciation.quality_flags.includes("grading_timeout"));
});
test("voice review: busy and lost responses back off without duplicating accepted answers", async () => {
	let now=0, messages=posed, busy=true, submissions=0;
	const deps=speechDependencies({getChat:async()=>({messages,turnInFlight:busy}),request:async()=>{submissions++;messages=[...posed,landed];throw new TypeError("fetch failed")}},{now:()=>now});
	const j=job(),signal=new AbortController().signal;
	await deps.grade(j,()=>{},signal); assert.equal(submissions,0); assert.equal(j.next_grade_at,1000);
	now=1000; busy=false; await deps.grade(j,()=>{},signal); assert.equal(submissions,1); assert.equal(j.next_grade_at,3000);
	now=3000; messages=[...messages,teacher]; assert.equal((await deps.grade(j,()=>{},signal))?.grading.score,8); assert.equal(submissions,1);
});

test("voice review: permanent answer rejection fails once for Response and thrown HTTP errors", async () => {
	for(const status of [400,401,403,404,422]) for(const shape of ["response","throw","cancel-error"]) {
		let submissions=0;const j=job();
		const deps=speechDependencies({getChat:async()=>({messages:posed,turnInFlight:false}),request:async()=>{
			submissions++;
			if(shape==="throw")throw Object.assign(new Error("HTTP rejected"),{status});
			if(shape==="cancel-error")return new Response(new ReadableStream({cancel(){throw new TypeError("fetch failed")}}),{status});
			return Response.json({error:"rejected"},{status});
		}});
		await assert.rejects(deps.grade(j,()=>{},new AbortController().signal),e=>e instanceof VoiceError&&e.code==="answer_rejected");
		assert.equal(submissions,1);assert.equal(j.next_grade_at,undefined);
	}
});
test("voice review: only 409 or network errors schedule a submission retry", async () => {
	for(const failure of [409,500,503,"network","unexpected","unexpected-type"] as const) {
		const j=job();const deps=speechDependencies({getChat:async()=>({messages:posed,turnInFlight:false}),request:async()=>{
			if(failure==="network")throw Object.assign(new Error("reset"),{code:"ECONNRESET"});
			if(failure==="unexpected")throw new Error("unexpected adapter failure");
			if(failure==="unexpected-type")throw new TypeError("unexpected adapter failure");
			return Response.json({error:"unavailable"},{status:failure});
		}},{now:()=>0});
		if(failure===409||failure==="network"){assert.equal(await deps.grade(j,()=>{},new AbortController().signal),undefined);assert.equal(j.next_grade_at,1000)}
		else await assert.rejects(deps.grade(j,()=>{},new AbortController().signal),e=>e instanceof VoiceError&&e.code==="grading_unavailable");
	}
});
test("voice review: grading deadline without a saved answer cannot return done", async t => {
	let now=1000;const deps=speechDependencies({getChat:async()=>({messages:posed,turnInFlight:false}),request:async()=>Response.json({ok:true})},{now:()=>now,gradingTimeoutMs:100});
	const {jobs}=setup(t,dependencies({grade:deps.grade}),()=>now);const p=await jobs.prepare({session_id:"s"},base);await jobs.upload(jobs.get(p.job_id),audio());
	await until(()=>jobs.get(p.job_id).post_acknowledged===true);await pause();
	now+=2000;await until(()=>{jobs.status(p.job_id);return jobs.get(p.job_id).status==="error"});
	assert.equal(jobs.status(p.job_id).error?.code,"grading_unavailable");assert.equal(jobs.status(p.job_id).result,undefined);
});
test("voice review: offline-at-deadline fails even with an acknowledged POST or earlier partial feedback", async () => {
	for(const observed of [false,true]) {
		let now=0,offline=false;const j=job();
		const deps=speechDependencies({getChat:async()=>{if(offline)throw new Error("offline");return {messages:observed?[...posed,landed,teacher]:posed,turnInFlight:observed}},request:async()=>Response.json({ok:true})},{now:()=>now,gradingTimeoutMs:100});
		await deps.grade(j,()=>{},new AbortController().signal);offline=true;now=101;
		await assert.rejects(deps.grade(j,()=>{},new AbortController().signal),e=>e instanceof VoiceError&&e.code==="grading_unavailable");
	}
});
test("voice review: uncertain POST is retried only after a fresh saved-answer check", async () => {
	let messages=posed,submissions=0;const observations:string[]=[];const j=job();
	const deps=speechDependencies({getChat:async()=>{observations.push("GET");return {messages,turnInFlight:false}},request:async()=>{observations.push("POST");submissions++;if(submissions===1)throw new TypeError("fetch failed");messages=[...posed,landed,teacher];return Response.json({ok:true})}});
	await deps.grade(j,()=>{},new AbortController().signal);await deps.grade(j,()=>{},new AbortController().signal);
	assert.deepEqual(observations,["GET","POST","GET","POST"]);
	assert.equal((await deps.grade(j,()=>{},new AbortController().signal))?.grading.score,8);assert.equal(submissions,2);
});
test("voice review: result polls complete grading after the analysis deadline, with no repeated ASR", async t => {
	let checks=0, recognitions=0, now=1000;
	const {jobs}=setup(t,dependencies({analyze:async()=>{recognitions++;return analysis},grade:async j=>{j.from=1;checks++;return checks===1?undefined:voiceResult(j.analysis!,"Score: 8/10")}}),()=>now);
	const p=await jobs.prepare({session_id:"s"},base);await jobs.upload(jobs.get(p.job_id),audio());
	await until(()=>checks===1); assert.equal(jobs.status(p.job_id).phase,"grading");
	now+=200000; await until(()=>{now+=1000;return jobs.status(p.job_id).status==="done"});
	assert.equal(recognitions,1); assert.equal(checks,2);
});

async function httpFixture(t: TestContext, uploadTimeoutMs=30000) {
	const {jobs,dir}=setup(t); const server=createServer((req,res)=>{void handleVoiceRequest(req,res,new URL(req.url!,base).pathname,jobs,scope=>req.headers.authorization==="Bearer test-review"&&scope==="review",{uploadTimeoutMs})});
	server.listen(0,"127.0.0.1");await once(server,"listening");const port=(server.address() as {port:number}).port;
	t.after(()=>new Promise<void>(r=>{server.closeAllConnections();server.close(()=>r())}));
	const prepared=await jobs.prepare({session_id:"s"},`http://127.0.0.1:${port}`);return {jobs,dir,port,prepared};
}
test("voice review: a disconnected upload can be retried on the same link", async t => {
	const {jobs,dir,port,prepared}=await httpFixture(t);
	const socket=connect(port,"127.0.0.1");socket.on("error",()=>{});await once(socket,"connect");
	socket.write(`POST ${new URL(prepared.upload_url).pathname} HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\nContent-Type: audio/wav\r\n\r\n20\r\nRIFF`);
	await until(()=>jobs.get(prepared.job_id).used_at!==undefined);socket.destroy();
	await until(()=>jobs.get(prepared.job_id).status==="error");assert.equal(fs.existsSync(path.join(dir,prepared.job_id+".audio")),false);
	const retry = await fetch(prepared.upload_url, { method: "POST", body: wav() });
	assert.equal(retry.status, 202);
	const { job_id } = await retry.json();
	assert.notEqual(job_id, prepared.job_id);
	await until(() => jobs.get(job_id).status === "done");
});
test("voice review: real socket inactivity timeout closes stalled upload and cleans audio", async t => {
	const {jobs,dir,port,prepared}=await httpFixture(t,50);
	const socket=connect(port,"127.0.0.1");socket.on("error",()=>{});await once(socket,"connect");
	socket.write(`POST ${new URL(prepared.upload_url).pathname} HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n20\r\nRIFF`);
	await until(()=>jobs.get(prepared.job_id).status==="error");assert.equal(jobs.get(prepared.job_id).error?.code,"upload_timeout");assert.equal(fs.existsSync(path.join(dir,prepared.job_id+".audio")),false);socket.destroy();
});
test("voice review: CORS/OPTIONS never grants cross-origin access or consumes a capability", async t => {
	const {jobs,prepared,port}=await httpFixture(t);
	for(const [method,url] of [["OPTIONS",prepared.upload_url],["OPTIONS",`http://127.0.0.1:${port}/audio-jobs/${prepared.job_id}/upload`],["GET",prepared.record_url]]) {
		const response=await fetch(url!,{method,headers:{Origin:"https://other.example","Access-Control-Request-Method":"POST"}});
		assert.equal(response.status,method==="OPTIONS"?404:200);
		assert.equal([...response.headers.keys()].some(k=>k.startsWith("access-control-")),false);
	}
	assert.equal(jobs.get(prepared.job_id).used_at,undefined);
	assert.equal((await fetch(`http://127.0.0.1:${port}/audio-jobs/${prepared.job_id}/upload`,{method:"POST",headers:{Authorization:"Bearer read-only"},body:wav()})).status,401);
});

const ffmpeg=process.env.LH_FFMPEG_PATH??"ffmpeg";
const hasFfmpeg=spawnSync(ffmpeg,["-version"],{windowsHide:true,stdio:"ignore"}).status===0;
test("voice review: ffmpeg probes MOV, 3GP, WebM, Ogg and other audio formats", { skip: !hasFfmpeg }, async () => {
	const dir = directory(), source = path.join(dir, "source.wav");
	fs.writeFileSync(source, wav());
	const cases = [["wav", "pcm_s16le"], ["webm", "libopus"], ["ogg", "libopus"], ["mov", "aac"], ["3gp", "aac"], ["m4a", "alac"], ["mp3", "libmp3lame"]];
	for (const [extension, codec] of cases) {
		const input = path.join(dir, `input.${extension}`), output = path.join(dir, `${extension}.wav`);
		execFileSync(ffmpeg, ["-v", "error", "-y", "-i", source, "-c:a", codec!, input], { windowsHide: true });
		await transcodeAudio(input, output, new AbortController().signal);
		assert.ok(fs.statSync(output).size > 1000, extension);
	}
});

test("voice MOV: real ffmpeg decodes trailing-moov AAC and ALAC M4A from stored files", {skip:!hasFfmpeg}, async () => {
	const dir = directory(), source = path.join(dir, "source.wav"); fs.writeFileSync(source, wav(15));
	for (const codec of ["aac", "alac"]) {
		const input = path.join(dir, `${codec} trailing moov.m4a`), output = path.join(dir, codec + ".wav");
		// Deliberately omit +faststart: the muxer writes moov after mdat.
		execFileSync(ffmpeg, ["-v", "error", "-y", "-i", source, "-c:a", codec, input], {windowsHide:true});
		const encoded = fs.readFileSync(input);
		assert.ok(encoded.indexOf(Buffer.from("moov")) > encoded.indexOf(Buffer.from("mdat")));
		if (codec === "aac") {
			const oldPipe = spawnSync(ffmpeg, ["-v", "error", "-xerror", "-f", "mp4", "-c:a", "aac", "-i", "pipe:0", "-f", "null", "-"], {input:encoded,windowsHide:true});
			assert.notEqual(oldPipe.status, 0, "fixture reproduces non-seekable input failure");
		}
		await transcodeAudio(input, output, new AbortController().signal);
		assert.ok(fs.statSync(output).size >= 14 * 32000, codec + " decodes the full clip");
	}
});

test("voice MOV: a 15-minute M4A above 40 MB reaches ASR after real FFmpeg decoding", { skip: !hasFfmpeg }, async t => {
	const dir = directory(), input = path.join(dir, "long.m4a");
	execFileSync(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "anoisesrc=r=48000:d=900:seed=20", "-c:a", "alac", "-sample_fmt", "s16p", input], { windowsHide: true });
	const inputBytes = fs.statSync(input).size;
	assert.ok(inputBytes > 40_000_000);
	const ffprobe = path.isAbsolute(ffmpeg) ? path.join(path.dirname(ffmpeg), process.platform === "win32" ? "ffprobe.exe" : "ffprobe") : "ffprobe";
	let seconds = 0;
	const { jobs } = setup(t, dependencies({
		transcode: transcodeAudio,
		analyze: async output => {
			seconds = Number(execFileSync(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", output], { encoding: "utf8", windowsHide: true }));
			return analysis;
		},
	}));
	const prepared = await jobs.prepare({ session_id: "long" }, base);
	const upload = await jobs.upload(jobs.get(prepared.job_id), fs.createReadStream(input));
	assert.equal(upload.upload_offset, inputBytes);
	await until(() => ["done", "error"].includes(jobs.get(upload.job_id).status));
	const result = jobs.status(upload.job_id);
	assert.equal(result.status, "done", result.error?.message);
	assert.equal(seconds, 900);
	assert.equal(result.result?.transcript, analysis.transcript);
});

test("voice review: an uploaded playlist cannot open a different file", { skip: !hasFfmpeg }, async () => {
	const dir = directory(), segment = path.join(dir, "fixture.ts"), playlist = path.join(dir, "playlist.audio");
	execFileSync(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=d=1", "-c:a", "aac", "-f", "mpegts", segment], { windowsHide: true });
	fs.writeFileSync(playlist, `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n${pathToFileURL(segment).href}\n#EXT-X-ENDLIST\n`);
	const output = path.join(dir, "out.wav");
	await assert.rejects(transcodeAudio(playlist, output, new AbortController().signal), error => error instanceof VoiceError && /not on whitelist|Not detecting m3u8\/hls/.test(error.message));
	assert.equal(fs.existsSync(output), false);
});

test("voice review: image uploads report ffmpeg's original missing-audio error", { skip: !hasFfmpeg }, async t => {
	const { jobs } = setup(t, dependencies({ transcode: transcodeAudio }));
	const image = Buffer.from("P6\n1 1\n255\n\xFF\x00\x00", "latin1");
	const prepared = await jobs.prepare({ session_id: "image" }, base);
	const status = await jobs.upload(jobs.get(prepared.job_id), (async function* () { yield image; })());
	await until(() => jobs.get(status.job_id).status === "error");
	const reason = jobs.status(status.job_id).error!.message;
	assert.match(reason, /Stream map .* matches no streams/);
	assert.match(reason, /0:a:0/);
});
