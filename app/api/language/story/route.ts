import { getComprehensibleStory } from "@/src/server/language-story";
export const runtime="nodejs";
export async function POST(request:Request) { try { return Response.json(await getComprehensibleStory(await request.json())); } catch { return Response.json({spoken:"故事暂时无法生成，请稍后重试。",data:{error:"story_unavailable"}},{status:503}); } }
