import { getLanguageDrill } from "@/src/server/language-drill";
export const runtime="nodejs";
export async function POST(request:Request) { return Response.json(getLanguageDrill(await request.json())); }
