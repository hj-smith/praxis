import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import type { RecallDocument, RecallFeedback, RecallIndex } from "../core/recall.ts";

export interface RecallShard {
	fingerprint: string;
	documents: RecallDocument[];
	skipped?: Array<{ filePath: string; reason: string }>;
}

export interface RecallCache extends RecallIndex {
	builtAt: string;
	shards: Record<string, RecallShard>;
	skipped: Array<{ filePath: string; reason: string }>;
	embeddings?: { identity: string; vectors: Record<string, number[]> };
}

export function createRecallStore(directory = path.join(PATHS.data, "recall")) {
	const indexFile = path.join(directory, "index.json");
	const feedbackFile = path.join(directory, "feedback.jsonl");
	return {
		readIndex(): RecallCache | null {
			try {
				return JSON.parse(fs.readFileSync(indexFile, "utf8")) as RecallCache;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw error;
			}
		},
		writeIndex(index: RecallCache): void {
			fs.mkdirSync(directory, { recursive: true });
			fs.writeFileSync(indexFile, JSON.stringify(index) + "\n");
		},
		readFeedback(): RecallFeedback[] {
			let text: string;
			try {
				text = fs.readFileSync(feedbackFile, "utf8");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
				throw error;
			}
			return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as RecallFeedback);
		},
		appendFeedback(feedback: RecallFeedback): void {
			fs.mkdirSync(directory, { recursive: true });
			fs.appendFileSync(feedbackFile, JSON.stringify(feedback) + "\n");
		},
	};
}

export const recallStore = createRecallStore();
