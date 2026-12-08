import { z } from "zod";
import { buildLessonMemoryView, editLessonMemory } from "@/src/core";
import { emit } from "@/src/core/events";
import { stores } from "@/src/server";
import { storeFileErrorResponse } from "@/src/store/read-file";

const editSchema = z.object({
	action: z.enum(["create", "update", "delete", "restore", "resolve"]),
	kind: z.enum(["misconception", "commitment", "anchor", "pendingQuestion", "analogy", "stationSummary"]),
	id: z.string().optional(),
	fields: z.record(z.string(), z.string()).optional(),
});

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	try {
		const edit = editSchema.parse(await req.json());
		const chat = stores.chatStore.getChat(id);
		if (!chat) return Response.json({ error: "找不到课堂" }, { status: 404 });
		const memory = editLessonMemory(chat, chat.memory, edit);
		if (!memory) return Response.json({ error: "找不到这条课堂记忆，或这类记忆不支持该操作" }, { status: 404 });
		stores.chatStore.updateMemory!(id, () => memory);
		emit("record-changed", { chatId: id });
		return Response.json({ memory: buildLessonMemoryView({ ...chat, memory }) });
	} catch (error) {
		return storeFileErrorResponse(error) ?? Response.json({ error: error instanceof Error ? error.message : String(error) }, {
			status: error instanceof SyntaxError || error instanceof z.ZodError ? 400 : 500,
		});
	}
}
