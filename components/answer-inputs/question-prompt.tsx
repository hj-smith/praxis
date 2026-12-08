"use client";

import { useMemo } from "react";
import { ToolContentResponse, streamdownRehypePlugins } from "@/components/ai-elements/message";
import { useT } from "@/lib/i18n";
import type { AnswerAssessmentItem } from "@/src/core";

type HtmlNode = { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: HtmlNode[] };
export const questionBlankMarker = /(?:\bblank)?\{\{([^{}\n]+)\}\}/gi;

function rehypeQuestionBlanks({ labels, answers }: { labels: string[]; answers?: AnswerAssessmentItem[] }) {
	const [number, correct, incorrect, unanswered] = labels;
	const marker = questionBlankMarker;
	const describe = (id: string) => {
		const item = answers?.find((row) => row.id === id);
		const label = number!.replace("\u0000", () => id);
		const value = item?.actual;
		const state = item ? item.correct ? correct : value === undefined ? unanswered : incorrect : undefined;
		return { label, value, state, correct: item?.correct };
	};

		const latexEscapes: Record<string, string> = { "\\": "\\textbackslash{}", "^": "\\textasciicircum{}", "~": "\\textasciitilde{}" };
	const mathText = (value: string) => `\\text{${value.replace(/[\\{}$&#%_^~]/g, (char) => latexEscapes[char] ?? `\\${char}`)}}`;
	const formula = (value?: string) => /^(?:\$([^$\n]+)\$|\\\(([^\n]+)\\\))$/.exec(value?.trim() ?? "")?.slice(1).find(Boolean);
		const visit = (node: HtmlNode): void => {
			if (node.tagName === "code") {
				const classes = node.properties?.className;
				const source = node.children?.[0];
				if (Array.isArray(classes) && classes.includes("language-math") && source?.value) {
					source.value = source.value.replace(marker, (_, id: string) => {
						const { label, value, state } = describe(id.trim());
						const latex = formula(value);
						const content = latex ? [mathText(label), `{${latex}}`, mathText(state ?? "")].join("\\;") : mathText([label, value, state].filter(Boolean).join(" "));
						return `\\underline{${content}}`;
					});
				}
				return;
			}
			node.children = node.children?.flatMap((child) => {
				if (child.type !== "text" || !child.value) {
					visit(child);
					return [child];
				}
				const parts: HtmlNode[] = [];
				let offset = 0;
				for (const match of child.value.matchAll(marker)) {
					const id = match[1]!.trim();
					const { label, value, state, correct } = describe(id);
				const latex = formula(value);
				const children: HtmlNode[] = latex ? [
					{ type: "text", value: `${label} · ` },
					{ type: "element", tagName: "code", properties: { className: ["language-math", "math-inline"] }, children: [{ type: "text", value: latex }] },
					{ type: "text", value: ` · ${state}` },
				] : [{ type: "text", value: [label, value, state].filter(Boolean).join(" · ") }];
					parts.push({ type: "text", value: child.value.slice(offset, match.index) }, {
						type: "element", tagName: "span",
						properties: { className: ["inline-block", "mx-0.5", "min-w-12", "rounded-sm", "border-b", "px-1.5", "text-center", "text-sm", correct === true ? "text-success" : correct === false && value !== undefined ? "text-destructive" : "text-muted-foreground", "bg-muted"], dataQuestionBlank: id },
						children,
					});
					offset = match.index + match[0].length;
				}
				return parts.length ? [...parts, { type: "text", value: child.value.slice(offset) }] : [child];
			});
		};
	return visit;
}

export function QuestionPrompt({ text, fillBlanks, items }: { text: string; fillBlanks: boolean; items?: AnswerAssessmentItem[] }) {
	const t = useT();
	const plugins = useMemo<typeof streamdownRehypePlugins>(() => {
		if (!fillBlanks) return streamdownRehypePlugins;
		// Streamdown caches processors by plugin name and options, so replies and locale belong in options.
		const labels = [t("lang.answer.blankNumber", { number: "\u0000" }), t("lang.answer.itemCorrect"), t("lang.answer.itemIncorrect"), t("lang.answer.unanswered")];
		return [...streamdownRehypePlugins, [rehypeQuestionBlanks, { labels, answers: items }]];
	}, [fillBlanks, items, t]);
	return <ToolContentResponse rehypePlugins={plugins}>{text}</ToolContentResponse>;
}
