import { audioResponse } from "@/src/server/language-audio";
export const runtime="nodejs";
export async function GET(_request:Request,context:{params:Promise<{id:string}>}) { return audioResponse((await context.params).id); }
