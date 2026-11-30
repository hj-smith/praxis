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
