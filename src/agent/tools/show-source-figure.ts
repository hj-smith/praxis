import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ChatStore } from "../../core/ports.ts";
import type { ShowImageDetails } from "../../core/contracts.ts";
import { realHeadless } from "../subagents/headless.ts";
import { serverExecute, type ImageFileResult } from "../tool-execute.ts";
import { learnerImageFromBytes } from "./learner-image.ts";

const input = Type.Object({
	sourceId: Type.String({ description: "The sourceId on the figure line in lesson context or recall." }),
	figureId: Type.String({ description: "The fig_… identifier on that same line." }),
	caption: Type.Optional(Type.String({ description: "A short line directing the learner to the relevant detail. The card already shows the figure number." })),
});

export type LoadSourceFigure = (sourceId: string, figureId: string) => Promise<{
	figure: { label: string; caption: string; file: string };
	bytes: Buffer;
	mime: string;
} | undefined>;

export function createShowSourceFigureTool(
	ctx: { chatId: string; chatStore: Pick<ChatStore, "saveImageSnapshot"> },
	load: LoadSourceFigure,
): AgentTool<typeof input> {
	return {
		name: "show_source_figure",
		label: "show_source_figure",
		description: "Immediately show the learner an original figure listed in lesson context or recall. Use the provided sourceId and figureId. The optional caption directs attention; the original figure number remains visible.",
		parameters: input,
		execute: serverExecute("show_source_figure", input, async ({ sourceId, figureId, caption }, { signal }): Promise<ImageFileResult> => {
			const item = await load(sourceId, figureId);
			if (!item) throw new Error(`没有找到资料原图 ${sourceId}/${figureId}`);
			const { figure, mime } = item;
			const bytes = mime === "image/svg+xml" ? await realHeadless.renderSvg(item.bytes.toString("utf8"), { nativeOnly: true }) : item.bytes;
			const image = await learnerImageFromBytes(bytes, figure.file, signal);
			ctx.chatStore.saveImageSnapshot(ctx.chatId, image.snapshotId, image);
			const note = caption?.trim() || figure.caption;
			const details: ShowImageDetails = {
				path: image.path, snapshotId: image.snapshotId, mimeType: image.mimeType,
				width: image.width, height: image.height,
				caption: note.replace(/^报告\s*/, "").startsWith(figure.label) ? note : [figure.label, note].filter(Boolean).join(" "),
			};
			return { text: `已展示原图 ${figure.label}（${sourceId}/${figureId}）。`, details };
		}),
	};
}
