import { z } from "zod";
export const drillInput=z.object({lang:z.string().min(1).max(32),kinds:z.array(z.enum(["chunk_say","chunk_listen","shadow"])).min(1).default(["chunk_say","chunk_listen","shadow"]),budget_minutes:z.number().positive().max(120).default(5),max_items:z.number().int().min(1).max(100).default(5)});
export const storyInput=z.object({lang:z.string().min(1).max(32),minutes:z.number().int().min(1).max(15).default(3),topic:z.string().max(300).default("")});
