import type { QuestionAnswerData } from "../../core/question-core.ts";
import { ChatInputError } from "../../core/input-events.ts";
import { normalizeLearnerImage } from "./learner-image.ts";

/** Use the learner-image decoder and storage limits before persisting a drawing. */
export async function normalizeSketchAnswer(answer: QuestionAnswerData): Promise<void> {
	const sketch = answer.response?.sketch;
	if (!sketch) return;
	try {
		const image = await normalizeLearnerImage(Buffer.from(sketch.data, "base64"));
		if (image.mimeType !== "image/png" && image.mimeType !== "image/jpeg") throw new Error("Unexpected stored image format");
		answer.response!.sketch = { mimeType: image.mimeType, data: image.data, width: image.width, height: image.height };
	} catch (error) {
		throw new ChatInputError(`Cannot submit sketch: ${(error as Error).message}`);
	}
}
