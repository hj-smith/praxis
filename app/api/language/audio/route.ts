import { queueAudio } from "@/src/server";
export const runtime="nodejs";
export async function POST(request:Request) { const {text,lang}=await request.json(); return Response.json(queueAudio(text,lang)); }
