import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { IncomingMessage,ServerResponse } from "node:http";
import { drillInput,storyInput } from "../src/core/language-tools.ts";
import { capabilitySigner } from "./voice-capability.ts";
import type { VoiceService } from "./voice-jobs.ts";
export const LANGUAGE_TOOL_SCOPES={get_language_drill:"review",get_comprehensible_story:"review"} as const;
type Transport=(p:string,i?:RequestInit)=>Promise<Response>;
export function languageTools(request:Transport,voiceDir:string,dataDir:string,jobs:VoiceService) {
 const signer=capabilitySigner(voiceDir,"audio"),dir=path.join(dataDir,"language","links");fs.mkdirSync(dir,{recursive:true});
 function link(url:string,base:string) {
  const expires=Date.now()+86400000;
  const id=createHash("sha256").update(`${url}:${expires}`).digest("hex").slice(0,32);
  fs.writeFileSync(path.join(dir,id+".json"),JSON.stringify({url,expires}));
  return `${base}/a/${signer.sign(id)}`;
 }
 return {
  link,
  verify:(token:string)=>signer.verifyCapability(token.replace(/\.wav$/,"")),
  async handle(req:IncomingMessage,res:ServerResponse,pathname:string) {
   if(!pathname.startsWith("/a/")) return false;
   const token=pathname.slice(3).replace(/\.wav$/,"");
   try {
    const id=signer.verify(token),record=JSON.parse(fs.readFileSync(path.join(dir,id+".json"),"utf8"));
    if(record.expires<Date.now()) {res.writeHead(410).end();return true;}
    if(pathname.endsWith(".wav")) {const r=await request(record.url);res.writeHead(r.status,{"Content-Type":r.headers.get("Content-Type")??"audio/wav","Cache-Control":"no-store"});res.end(Buffer.from(await r.arrayBuffer()));}
    else {res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Referrer-Policy":"no-referrer"});res.end(`<!doctype html><html lang="zh"><meta name="viewport" content="width=device-width"><title>语言示范音</title><main><h1>语言示范音</h1><p id="state">音频准备中会自动重试。</p><audio id="a" controls src="${pathname}.wav"></audio><p><button id="slow">慢速 0.75×</button><button id="normal">正常速度</button><label><input id="loop" type="checkbox">单句重复</label></p></main><script>const a=document.getElementById('a');slow.onclick=()=>a.playbackRate=.75;normal.onclick=()=>a.playbackRate=1;loop.onchange=()=>a.loop=loop.checked;a.oncanplay=()=>state.textContent='音频准备中或已就绪，可播放时请点击播放';a.onerror=async()=>{const r=await fetch(a.src);if(r.status===503){state.textContent='示范音暂时无法生成，请先阅读正文。';return;}state.textContent='正在生成，请稍候';setTimeout(()=>a.load(),5000)};</script></html>`);}
   } catch {res.writeHead(404).end();}return true;
  },
  register(server:McpServer,base:string) {
   async function invoke(route:string,input:unknown) {
    const response=await request(route,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(input),signal:AbortSignal.timeout(180000)});
    const envelope=await response.json();
    const items=envelope.data?.items??envelope.data?.paragraphs??[];
    for(const item of items) if(item.audio_url) {
     item.audio_url=link(item.audio_url,base);
     if(item.kind==="shadow") Object.assign(item,await jobs.preparePractice(item.expected,(input as {lang:string}).lang,item.audio_url+".wav",base));
    }
    if(envelope.data?.audio_url) envelope.data.audio_url=items[0]?.audio_url;
    return {content:[{type:"text" as const,text:JSON.stringify(envelope)}],structuredContent:envelope,...(!response.ok?{isError:true}:{})};
   }
   server.registerTool("get_language_drill",{description:"Language practice, one item at a time; learner answers first. Never reveal expected/rubric before answering. Move pending audio items later. Record the learner's actual words with record_review. Shadow recording only analyzes speech; use review_hint as suggested grade.",inputSchema:drillInput.shape},input=>invoke("/api/language/drill",input));
   server.registerTool("get_comprehensible_story",{description:"Evening comprehensible story, cached for the Shanghai date. Give audio or text first, then ask the two comprehension questions one at a time. Never reveal answer_points before learner answers. known_coverage is an estimate. Paragraphs have separate audio links.",inputSchema:storyInput.shape},input=>invoke("/api/language/story",input));
  }
 };
}
