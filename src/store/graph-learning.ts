import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import type { ReviewEvent } from "../core/review.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";
import { readJsonIfExists } from "./read-file.ts";

export interface GraphQuiz {
	id: string;
	nodeId: string;
	contrastId?: string;
	question: string;
	options: string[];
	correctIndex: number;
	explanation: string;
	result?: { selectedIndex: number; event: ReviewEvent };
}

interface GraphLearningRecord {
	selfKnown: Record<string, boolean>;
	quizzes: GraphQuiz[];
}

export function createGraphLearningStore(file: string) {
	const read = (): GraphLearningRecord =>
		(readJsonIfExists(file) as GraphLearningRecord | undefined) ?? { selfKnown: {}, quizzes: [] };
	const save = (record: GraphLearningRecord) => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		writeFileAtomicSync(file, JSON.stringify(record));
	};
	return {
		knownIds: () => Object.entries(read().selfKnown).filter(([, known]) => known).map(([id]) => id),
		events: () => read().quizzes.flatMap(({ result }) => result ? [result.event] : []),
		mark(nodeId: string, known: boolean) {
			const record = read();
			record.selfKnown[nodeId] = known;
			save(record);
		},
		add(quiz: GraphQuiz) {
			const record = read();
			record.quizzes.push(quiz);
			save(record);
		},
		grade(nodeId: string, id: string, selectedIndex: number, at: number) {
			const record = read();
			const quiz = record.quizzes.find((item) => item.id === id && item.nodeId === nodeId);
			if (!quiz || selectedIndex < 0 || selectedIndex >= quiz.options.length) return null;
			if (!quiz.result) {
				const correct = selectedIndex === quiz.correctIndex;
				quiz.result = { selectedIndex, event: {
					nodeId, chatId: `graph-quiz:${id}`, concludeCallId: id, source: "graph-quiz",
					channel: "typed", ...(quiz.contrastId && {
						questionType: "contrast",
						...(!correct && { confusionPair: [nodeId, quiz.contrastId] as [string, string] }),
					}), grade: correct ? 3 : 1, correct, at,
				} };
				save(record);
			}
			return { ...quiz.result, explanation: quiz.explanation, correctIndex: quiz.correctIndex };
		},
	};
}

export const graphLearningStore = createGraphLearningStore(
	path.join(/* turbopackIgnore: true */ PATHS.graph, "learning.json"),
);
