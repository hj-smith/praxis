import { runInNewContext } from "node:vm";
import { RECORDING_SCRIPT } from "./voice-page.ts";
import {test} from "node:test";
import assert from "node:assert/strict";
import {speechDependencies} from "./voice-speech.ts";
import type {LhMessage} from "../src/core/index.ts";
import type {VoiceJob} from "./voice-jobs.ts";
test("saved spoken answer with another pending question finishes immediately; open ask accepts audio",async()=>{
 const ask={id:"ask",role:"assistant",content:[{type:"toolCall",id:"q2",name:"ask_user_question",arguments:{question:"Tell me about your work."}}],timestamp:1} as unknown as LhMessage;
 const saved={id:"saved",role:"toolResult",toolCallId:"q1",toolName:"probe",content:[],details:{spoken:{via:"speech",transcript:"Hello"}},timestamp:1} as unknown as LhMessage;
 const deps=speechDependencies({getChat:async()=>({messages:[ask,saved],turnInFlight:false}),request:async()=>{throw new Error("must not resubmit");}});
 const job={session_id:"copy",question_id:"q1",analysis:{transcript:"Hello",lang:"en",durationMs:1000,reference:"",scoringMode:"transcript-only",words:[],pronunciation:null,notes:[]}} as unknown as VoiceJob;
 assert.ok(await deps.grade(job,()=>{},new AbortController().signal));
 assert.equal((await deps.question("copy")).answer_as,"text");
});

test("a second recording preserves its own transcript after the original answer has been saved", async () => {
 const original = { role: "toolResult", toolCallId: "q1", details: { spoken: { via: "speech", transcript: "Original recording" } } } as unknown as LhMessage;
 const deps = speechDependencies({
  getChat: async () => ({ messages: [original], turnInFlight: false }),
  request: async () => { throw new Error("must not resubmit the original answer"); },
 });
 const job: VoiceJob = {
  id: "attempt-2", link_id: "attempt-1", session_id: "s", question_id: "q1", prompt_text: "Question", lang: "en", created_at: 1, status: "running",
  analysis: { transcript: "Second recording", lang: "en", durationMs: 1000, reference: "transcript", scoringMode: "text-confidence-only", words: [], pronunciation: null, notes: [] },
 };
 const result = await deps.grade(job, () => {}, new AbortController().signal);
 assert.equal(result?.transcript, "Second recording");
 assert.match(result!.spoken_summary, /录音已转写保存/);
});

test("phone recording remains sendable when local draft storage is unavailable", async () => {
	const listeners = new Map<string, () => void | Promise<void>>();
	function element(id: string) {
		return {
			textContent: "", disabled: false, hidden: false, value: "",
			files: [new Blob(["audio bytes"], { type: "audio/webm" })],
			addEventListener: (name: string, callback: () => void | Promise<void>) => listeners.set(id + ":" + name, callback),
			removeAttribute() {}, focus() {},
		};
	}
	const elements = new Map<string, ReturnType<typeof element>>();
	const byId = (id: string) => {
		if (!elements.has(id)) elements.set(id, element(id));
		return elements.get(id)!;
	};
	let uploaded = false;
	runInNewContext(RECORDING_SCRIPT, {
		document: { getElementById: byId },
		window: { addEventListener() {} },
		location: { pathname: "/r/fixture" },
		URL, Blob, clearTimeout() {}, setTimeout() {},
		fetch: async (url: string, init?: RequestInit) => {
			if (url.startsWith("/upload/")) {
				assert.equal(await (init?.body as Blob).text(), "audio bytes");
				uploaded = true;
			}
			return Response.json({
				job_id: "fixture", status: uploaded ? "queued" : "waiting_for_audio",
				upload_offset: uploaded ? 11 : 0, upload_used: uploaded,
			});
		},
	});
	await new Promise<void>(resolve => setImmediate(resolve));
	await listeners.get("file:change")!();
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.match(byId("status").textContent, /离开页面后可能无法续传/);
	assert.equal(byId("send").disabled, false);
	await listeners.get("send:click")!();
	assert.equal(uploaded, true);
	assert.match(byId("status").textContent, /已收到/);
	assert.doesNotMatch(byId("status").textContent, /上传失败/);
	assert.equal(byId("record").disabled, false);
	assert.equal(byId("file").disabled, false);
});
