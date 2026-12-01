// Learner-image normalization runs off the server thread and is terminable on abort.
// Re-encoding removes source metadata and bakes orientation before storage/model use.
import { parentPort } from "node:worker_threads";
import { resizeImageInProcess } from "./resize-core.mjs";

parentPort.once("message", async ({ bytes }) => {
	try {
		const result = await resizeImageInProcess(bytes, "image/png", { maxWidth: 1600, maxHeight: 1600, maxBytes: 1024 * 1024 }, true);
		if (!result) throw new Error("Could not shrink image to an embeddable size");
		parentPort.postMessage({ result });
	} catch (error) {
		parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) });
	}
});
