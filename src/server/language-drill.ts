import { createHash, randomUUID } from "node:crypto";
import type { GraphNode } from "../core/contracts/graph.ts";
import type { CompanionItem } from "../core/companion-review.ts";
import { drillInput } from "../core/language-tools.ts";
import { eligibleItems } from "./companion-review.ts";
import { companionReviewStore } from "../store/companion-review.ts";
import { queueAudio } from "./language-audio.ts";
export function languageText(node: Pick<GraphNode,"name"|"statement"|"aliases">) {
 const fields=[node.name,node.statement,...node.aliases];
 const segments=fields.flatMap(s=>s.match(/[A-Za-z][A-Za-z0-9'’ ,.!?;:()\/-]*/g)??[]).map(s=>s.trim()).filter(Boolean);
 const english=segments.sort((a,b)=>b.length-a.length)[0]??"";
 const chinese=[node.statement,node.name,...node.aliases].find(s=>/[\u3400-\u9fff]/.test(s))?.replace(/[A-Za-z][A-Za-z0-9'’ ,.!?;:()\/-]*/g,"").replace(/^[\s：:—–-]+|[\s：:—–-]+$/g,"").trim()??"";
 return {english,chinese};
}
export function languageCandidates(lang:string) { return eligibleItems({lang,modality:"voice",budget_minutes:120,max_items:100,exclude_active_lessons:false}); }
export function getLanguageDrill(raw:unknown) {
 const input=drillInput.parse(raw), {remaining,nodes}=languageCandidates(input.lang);
 const items:CompanionItem[]=[];
 const limit=Math.min(input.max_items,Math.floor(input.budget_minutes));
 for(const kind of ["chunk_say","chunk_listen","shadow"] as const) {
  if(!input.kinds.includes(kind)) continue;
  for(const card of remaining) {
   if(items.filter(i=>i.kind===kind).length>=limit) break;
   const node=nodes.get(card.id)!, {english,chinese}=languageText(node); if(!english||!chinese) continue;
   const prompt=kind==="chunk_say"?`请用英语说：${chinese}`:kind==="chunk_listen"?"听示范音，说出它的意思。":"先听示范音，再跟读。";
   const audio=queueAudio(english,input.lang);
   if(audio.status==="unavailable" && kind!=="chunk_say") continue;
   const expected=kind==="chunk_listen"?chinese:english;
   const item_id="li_"+createHash("sha256").update(JSON.stringify([node.id,kind,prompt,expected])).digest("hex").slice(0,32);
   items.push({item_id,prop_ids:[node.id],kind,facet:kind==="chunk_listen"?"listen":"speak",prompt_spoken:prompt,prompt_text:prompt,expected,rubric:[expected],hints:{R1:"想想这句话的意思。",R2:chinese,R3:expected},confusion_with:[],due:card.due,retrievability:card.retrievability??null,audio_url:`/api/language/audio/${audio.id}`,audio_status:audio.status});
  }
 }
 // Round-robin concepts within each kind, reserving a slot per requested kind.
 const selected:CompanionItem[]=[];
 for(const kind of input.kinds) { const first=items.find(i=>i.kind===kind); if(first && selected.length<limit) selected.push(first); }
 for(const item of items) if(selected.length<limit&&!selected.includes(item)) selected.push(item);
 selected.sort((a,b)=>["chunk_say","chunk_listen","shadow"].indexOf(a.kind!)-["chunk_say","chunk_listen","shadow"].indexOf(b.kind!));
 const queue_token=`rq_${Date.now()}_${randomUUID()}`; companionReviewStore.saveQueue(queue_token,selected);
 return {spoken:selected.length?`准备好了，共${selected.length}道语言练习。我们一次做一道，先请你回答。`:"目前没有可用的到期语言片段。",data:{queue_token,items:selected}};
}
