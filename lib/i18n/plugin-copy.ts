import { englishT, type T } from "./translate";

type PluginCopy = { id: string; origin: string; manifest?: { name: string; description?: string } | null };

const coreCopy = {
	flashcards: { name: "upstream.flashcardsName", description: "upstream.flashcardsDescription" },
	"coding-questions": { name: "upstream.codingQuestionsName", description: "upstream.codingQuestionsDescription" },
	"drawing-pad": { name: "upstream.drawingPadName", description: "upstream.drawingPadDescription" },
	"rich-code-blocks": { name: "upstream.richCodeName", description: "upstream.richCodeDescription" },
} as const;

export function pluginName(t: T, info: PluginCopy): string {
	const copy = info.origin === "core" ? coreCopy[info.id as keyof typeof coreCopy] : undefined;
	return copy && info.manifest?.name === englishT(copy.name) ? t(copy.name) : info.manifest?.name ?? info.id;
}

export function pluginDescription(t: T, info: PluginCopy): string | undefined {
	const copy = info.origin === "core" ? coreCopy[info.id as keyof typeof coreCopy] : undefined;
	return copy && info.manifest?.description === englishT(copy.description) ? t(copy.description) : info.manifest?.description;
}

export function pluginItemLabel(t: T, pluginId: string, label: string): string {
	if (pluginId !== "coding-questions") return label;
	if (label === "Coding question") return t("upstream.codingQuestionLabel");
	if (label === "Coding problem") return t("upstream.codingProblemLabel");
	return label;
}
