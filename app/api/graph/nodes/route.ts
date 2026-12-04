import { z } from "zod";
import { refactorGraph } from "@/src/server";

const node = z.object({ name: z.string().default(""), statement: z.string().default("") });

export async function POST(req: Request) {
	const parsed = node.safeParse(await req.json().catch(() => null));
	if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message }, { status: 400 });
	return Response.json(refactorGraph([{ kind: "create", ...parsed.data }]), { status: 201 });
}
