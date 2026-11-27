import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { PATHS } from "../../config.ts";
import { createSpeechProxy } from "./speech.ts";
const dir = path.join(PATHS.data, "language", "audio");
export interface AudioRecord { id: string; text: string; lang: string; status: "pending" | "ready" | "unavailable"; latency_ms?: number; error?: string }
const file = (id: string, ext: string) => path.join(dir, `${id}.${ext}`);
let active = false;
export function audioStatus(id: string): AudioRecord | undefined {
 if (!/^[a-f0-9]{32}$/.test(id)) return;
 try { return JSON.parse(fs.readFileSync(file(id,"json"),"utf8")); } catch { return; }
}
function save(r: AudioRecord) { fs.writeFileSync(file(r.id,"json"),JSON.stringify(r)); }
async function drain() {
 if (active) return; active=true;
 try {
  for (;;) {
   const next = fs.readdirSync(dir).filter(f=>f.endsWith(".json")).map(f=>audioStatus(f.slice(0,-5))).find(r=>r?.status==="pending");
   if (!next) break;
   const start=Date.now();
   try {
    const response=await createSpeechProxy()(new Request("http://localhost/api/speech/tts",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({text:next.text,lang:next.lang,engine:"voxcpm2",speed:1})}),"tts");
    if (!response.ok) { const detail=await response.json().catch(()=>({})); throw new Error(detail.detail ?? detail.error ?? `tts_http_${response.status}`); }
    fs.writeFileSync(file(next.id,"wav"),Buffer.from(await response.arrayBuffer())); next.status="ready";
   } catch(e) { next.status="unavailable"; next.error=(e as Error).message; }
   next.latency_ms=Date.now()-start; save(next);
  }
 } finally { active=false; }
}
export function queueAudio(text: string, lang: string) {
 fs.mkdirSync(dir,{recursive:true});
 const id=createHash("sha256").update(JSON.stringify([text,lang,"voxcpm2",1])).digest("hex").slice(0,32);
 let record=audioStatus(id); const cache_hit=!!record;
 if (!record) { record={id,text,lang,status:"pending"}; save(record); }
 setTimeout(()=>void drain(),0);
 return {...record,cache_hit};
}
export function audioResponse(id:string) {
 const record=audioStatus(id);
 if (!record) return Response.json({error:"not_found"},{status:404});
 if(record.status!=="ready") return Response.json(record,{status:record.status==="pending"?202:503,headers:{"Retry-After":"5"}});
 return new Response(fs.readFileSync(file(id,"wav")),{headers:{"Content-Type":"audio/wav","Cache-Control":"public, max-age=86400"}});
}
