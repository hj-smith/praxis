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
