/**
 * A LearnHarness session as plain chat content for an external agent (pure — no IO).
 *
 * LearnHarness stays the teacher and the grader; this only turns the record
 * into text an MCP client can show, and turns the learner's reply into the
 * same AnswerRequest the desktop dock builds. Answers, reference solutions
 * and explanations are never emitted before the learner answers.
 */
import {
	activeProblemOf, buildAnswer, dismissedAnswer, isAnswerReady, isQuestionToolCall, isQuestionToolResult,
	normalizeOptions, parseChemFence, parseSayBlock, pendingQuestionOf, questionDataFor, sanitizeInlineSvg, seededRandom,
	shuffleOptions, toolQuestionKind,
	type AnswerRequest, type LhMessage, type QuestionAnswerData, type QuestionData, type QuizOption, type QuizToolInput,
	type SayLine, type SpokenAnswer,
} from "@/src/core";

export type PhoneBlock =
	| { kind: "text"; text: string }
	| { kind: "image"; url: string; caption?: string }
	| { kind: "svg"; svg: string; caption?: string }
	/** A ```say / ```listen fence: lines the desktop reads aloud; `listen` is a listening exercise. */
	| { kind: "speech"; lines: SayLine[]; listen: boolean };

export interface PendingQuestionView {
	toolCallId: string;
	tool: string;
	qd: QuestionData;
	spec?: QuizToolInput;
}

const TYPE_LABEL: Record<string, string> = {
	single: "单选题", multi: "多选题", numeric: "数值题", ordering: "排序题", matching: "配对题",
	fill_blanks: "填空题", short_text: "简答题", formula: "公式题", code: "代码题", sketch: "画图题", spoken: "口语题",
};

const INTERACTIVE_TOOLS: Record<string, string> = {
	visual: "互动图示", demo: "互动演示", micro_lab: "小实验",
};

const letter = (index: number) => String.fromCharCode(65 + index);

/** Practice-dock inputs persist as markers, not user messages. */
const LEARNER_MARKERS = new Set(["practice-thinking", "practice-next", "problem-dismissed"]);

// ─── record → blocks ─────────────────────────────────────────────────────────

/** Is this message something the learner sent (text, answer, problem work)? */
export function isLearnerInput(message: LhMessage): boolean {
	const role = (message as { role?: string }).role;
	if (role === "user") return true;
	if (role === "custom") return LEARNER_MARKERS.has((message as { customType?: string }).customType ?? "");
	if (role === "toolResult") {
		const result = message as { toolName: string; details?: unknown };
		return isQuestionToolResult(result.toolName, result.details) && result.details !== null && result.details !== undefined;
	}
	return false;
}

/** Index just past the learner's last input — where the teacher's newest output starts. */
export function lastLearnerInputEnd(messages: readonly LhMessage[]): number {
	for (let i = messages.length - 1; i >= 0; i--) if (isLearnerInput(messages[i]!)) return i + 1;
	return 0;
}

/** Split markdown into prose and the visual fences the desktop renders as pictures. */
export function textBlocks(markdown: string, chemUrl: (smiles: string, label?: string) => string): PhoneBlock[] {
	const blocks: PhoneBlock[] = [];
	const fence = /```([\w-]+)?[^\n]*\n([\s\S]*?)```/g;
	let last = 0;
	const pushText = (text: string) => { if (text.trim()) blocks.push({ kind: "text", text: text.trim() }); };
	for (const match of markdown.matchAll(fence)) {
		const language = (match[1] ?? "").toLowerCase();
		const source = match[2] ?? "";
		if (language === "svg") {
			pushText(markdown.slice(last, match.index));
			const svg = sanitizeInlineSvg(source);
			blocks.push(svg ? { kind: "svg", svg } : { kind: "text", text: "（这里有一张示意图，没能转换，回电脑上可以看到。）" });
			last = match.index! + match[0].length;
		} else if (language === "chem" || language === "smiles") {
			pushText(markdown.slice(last, match.index));
			const parsed = parseChemFence(source);
			const species = (list: typeof parsed.reactants) => list.forEach((s) => blocks.push({ kind: "image", url: chemUrl(s.smiles, s.label), caption: s.label }));
			if (parsed.title) blocks.push({ kind: "text", text: parsed.title });
			species(parsed.reactants);
			if (parsed.kind === "reaction") {
				blocks.push({ kind: "text", text: `⟶ 反应${parsed.conditions ? `（${parsed.conditions}）` : ""}生成：` });
				species(parsed.products);
			}
			if (parsed.note) blocks.push({ kind: "text", text: parsed.note });
			if (parsed.reactants.length + parsed.products.length === 0) blocks.push({ kind: "text", text: "（这里有一个化学结构，没能识别，回电脑上可以看到。）" });
			last = match.index! + match[0].length;
		} else if (language === "say" || language === "listen") {
			pushText(markdown.slice(last, match.index));
			const { lines } = parseSayBlock(source);
			if (lines.length) blocks.push({ kind: "speech", lines, listen: language === "listen" });
			last = match.index! + match[0].length;
		}
	}
	pushText(markdown.slice(last));
	return blocks;
}

function planLines(mermaid: string): string[] {
	return [...mermaid.matchAll(/\w+\s*[[(]{1,2}"?([^"\])]+)"?[\])]{1,2}/g)].map((m) => m[1]!.trim());
}

function problemBlocks(args: Record<string, unknown>): string {
	const lines = ["【练习题】", String(args.statement ?? "").trim()];
	const steps = Array.isArray(args.steps) ? args.steps as { move?: string; why?: string; hidden?: boolean }[] : [];
	if (steps.length > 0 && args.mode !== undefined && ["worked", "completion"].includes(String(args.mode))) {
		lines.push("", "解题步骤：");
		steps.forEach((step, index) => {
			lines.push(step.hidden ? `${index + 1}. （这一步请你补上）` : `${index + 1}. ${step.move ?? ""}${step.why ? `\n   为什么：${step.why}` : ""}`);
		});
		if (typeof args.explainStep === "number") lines.push("", `请解释第 ${args.explainStep} 步为什么成立。`);
	}
	return lines.join("\n");
}

/** Everything the learner should see in messages[from…]: prose, teacher
 * messages, pictures, posed problems, concluded verdicts. Question calls are
 * not rendered here — the pending question is described separately. */
export function renderBlocks(
	messages: readonly LhMessage[],
	from: number,
	chemUrl: (smiles: string, label?: string) => string,
	chatImageUrl: (snapshotId: string) => string,
): PhoneBlock[] {
	const blocks: PhoneBlock[] = [];
	const problemArgs = new Map<string, Record<string, unknown>>();
	for (const message of messages) {
		if ((message as { role?: string }).role !== "assistant") continue;
		for (const block of (message as { content: { type: string; name?: string; id?: string; arguments?: unknown }[] }).content) {
			if (block.type === "toolCall" && block.name === "problem") problemArgs.set(block.id!, (block.arguments ?? {}) as Record<string, unknown>);
		}
	}
	for (const message of messages.slice(from)) {
		const role = (message as { role?: string }).role;
		if (role === "assistant") {
			const content = (message as { content: { type: string; text?: string; name?: string; arguments?: unknown }[] }).content;
			for (const block of content) {
				if (block.type === "text" && block.text) blocks.push(...textBlocks(block.text, chemUrl));
				if (block.type !== "toolCall") continue;
				const args = (block.arguments ?? {}) as Record<string, unknown>;
				const name = block.name!;
				if (name === "send_to_user" && typeof args.message === "string") blocks.push(...textBlocks(args.message, chemUrl));
				else if (name === "problem") blocks.push(...textBlocks(problemBlocks(args), chemUrl));
				else if (name === "probe_done" && typeof args.assessment === "string") blocks.push(...textBlocks(`【学情小结】\n${args.assessment}`, chemUrl));
				else if (name === "plan_init" && typeof args.mermaid === "string") {
					const lines = planLines(args.mermaid);
					if (lines.length) blocks.push({ kind: "text", text: `【学习计划】\n${lines.map((line, i) => `${i + 1}. ${line}`).join("\n")}` });
				} else if (name in INTERACTIVE_TOOLS) {
					blocks.push({ kind: "text", text: `（老师做了一个${INTERACTIVE_TOOLS[name]}，这里显示不了，回电脑打开这节课可以操作。）` });
				}
			}
		} else if (role === "toolResult") {
			const result = message as { toolName: string; toolCallId: string; details?: unknown; isError?: boolean };
			if (result.isError) continue;
			const details = result.details as Record<string, unknown> | undefined;
			if (result.toolName === "illustrate" && details?.kind === "illustrate" && Array.isArray(details.items)) {
				for (const item of details.items as { imageUrl: string; caption: string; sourceLabel?: string }[]) {
					blocks.push({ kind: "image", url: item.imageUrl, caption: item.sourceLabel ? `${item.caption}（${item.sourceLabel}）` : item.caption });
				}
			} else if (result.toolName === "show_image" && details && typeof details.snapshotId === "string") {
				blocks.push({ kind: "image", url: chatImageUrl(details.snapshotId), caption: typeof details.caption === "string" ? details.caption : undefined });
			} else if (result.toolName === "conclude") {
				const call = findCall(messages, result.toolCallId);
				const verdict = typeof call?.verdict === "string" ? call.verdict : "";
				const problem = lastProblemBefore(messages, result.toolCallId, problemArgs);
				const lines = ["【这道题的点评】", verdict];
				if (typeof problem?.modelSolution === "string") lines.push("", "参考解法：", problem.modelSolution);
				blocks.push(...textBlocks(lines.join("\n").trim(), chemUrl));
			}
		}
	}
	return blocks;
}

function findCall(messages: readonly LhMessage[], toolCallId: string): Record<string, unknown> | undefined {
	for (const message of messages) {
		if ((message as { role?: string }).role !== "assistant") continue;
		for (const block of (message as { content: { type: string; id?: string; arguments?: unknown }[] }).content) {
			if (block.type === "toolCall" && block.id === toolCallId) return (block.arguments ?? {}) as Record<string, unknown>;
		}
	}
	return undefined;
}

function lastProblemBefore(messages: readonly LhMessage[], toolCallId: string, problems: Map<string, Record<string, unknown>>): Record<string, unknown> | undefined {
	let latest: Record<string, unknown> | undefined;
	for (const message of messages) {
		if ((message as { role?: string }).role !== "assistant") continue;
		for (const block of (message as { content: { type: string; id?: string; name?: string }[] }).content) {
			if (block.type !== "toolCall") continue;
			if (block.id === toolCallId) return latest;
			if (block.name === "problem") latest = problems.get(block.id!);
		}
	}
	return latest;
}

// ─── the pending question ────────────────────────────────────────────────────

export function pendingQuestion(messages: readonly LhMessage[]): PendingQuestionView | null {
	const pending = pendingQuestionOf(messages);
	if (!pending || !isQuestionToolCall(pending.tool, pending.input)) return null;
	const input = pending.input as { question: string; details?: string };
	const qd = questionDataFor(pending.toolCallId, pending.tool, input);
	return { toolCallId: pending.toolCallId, tool: pending.tool, qd, spec: qd.kind === "quiz" ? input as unknown as QuizToolInput : undefined };
}

function rightOptionsShown(view: PendingQuestionView): QuizOption[] {
	return shuffleOptions(normalizeOptions(view.spec!.rightOptions), seededRandom(view.toolCallId));
}

/** The question as an external client shows it — never the answer key. */
export function describeQuestion(view: PendingQuestionView): string {
	const { qd, spec } = view;
	const type = spec?.answerType ?? (qd.kind === "quiz" ? (qd.mode === "multi-select" ? "multi" : "single") : undefined);
	const label = type ? TYPE_LABEL[type] ?? "题目" : qd.kind === "explain" ? "解释题" : "老师的问题";
	const lines = [`【${label}】`];
	const question = type === "fill_blanks" ? qd.question.replace(/\{\{(\d+)\}\}/g, "【空$1】") : qd.question;
	lines.push(question.trim());
	if (qd.context?.trim()) lines.push("", qd.context.trim());
	if (type === "matching") {
		lines.push("", "左边：", ...normalizeOptions(spec!.leftOptions).map((o, i) => `${i + 1}. ${o.label}`));
		lines.push("右边：", ...rightOptionsShown(view).map((o, i) => `${letter(i)}. ${o.label}`));
		lines.push("", "怎么答：写出配对，比如“1-B, 2-A”。");
	} else if (type === "ordering") {
		lines.push("", ...qd.options.map((o, i) => `${i + 1}. ${o.label}`));
		lines.push("", "怎么答：按正确顺序写出编号，比如“3,1,2”。");
	} else if (qd.options.length > 0) {
		lines.push("", ...qd.options.map((o, i) => `${i + 1}. ${o.label}`));
		lines.push("", qd.mode === "multi-select" ? "怎么答：写出所有选项的编号，比如“1,3”。" : "怎么答：回一个编号就行。");
		if (qd.kind === "ask") lines.push("都不合适也可以直接写你的想法。");
	} else if (type === "numeric") {
		lines.push("", spec!.unit ? "怎么答：写数值和单位，比如“3.5 MPa”。" : "怎么答：写一个数值。");
	} else if (type === "fill_blanks") {
		lines.push("", "怎么答：按顺序写每个空，用分号隔开，比如“答案1；答案2”。");
	} else if (type === "sketch") {
		lines.push("", "怎么答：画图题。把学习者画的图作为图片（send_message 的 image_base64）交上来，可以附几句说明；拿不到图片就跳过这题（skip）。");
	} else if (type === "spoken") {
		if (spec!.expected?.trim()) lines.push("", `请说：${spec!.expected.trim()}`);
		lines.push("", "怎么答：口语题。调用 prepare_audio_upload，把 record_url 发给学习者，并告诉他“收到后约 20 秒出结果”。聊天语音没有音频文件，请在链接页面录音；上传后自动分析。每 5 秒调用 get_spoken_result，最多等 90 秒，完成后读出 spoken_summary，再读 data.next。也可以让学习者直接说或打字，用 send_message 提交原话；两条路一样有效（文字提交没有发音证据）。");
	} else {
		lines.push("", "怎么答：直接写你的回答。");
	}
	if (qd.kind === "quiz") lines.push("可以顺便说有几成把握、怎么想的；不会就说“不知道”。");
	return lines.join("\n");
}

// ─── the learner's reply → the desktop's AnswerRequest ─────────────────────

const SPLIT = /[,，、;；\s]+/;

function pickOption(options: QuizOption[], token: string): QuizOption | undefined {
	const t = token.trim().replace(/[.。)）]$/, "");
	if (/^\d+$/.test(t)) return options[Number(t) - 1];
	if (/^[A-Za-z]$/.test(t)) return options[t.toUpperCase().charCodeAt(0) - 65];
	const norm = t.toLowerCase();
	return options.find((o) => o.label.trim().toLowerCase() === norm || o.value.toLowerCase() === norm);
}

export interface ReplyParts {
	text?: string;
	thinking?: string;
	confidence?: number;
	dontKnow?: boolean;
	photo?: { mimeType: "image/png" | "image/jpeg"; data: string };
	/** A recognised voice message, for spoken questions. */
	spoken?: SpokenAnswer;
}

/** Build the graded answer exactly as the desktop dock would, or say what is missing. */
export function answerFromReply(view: PendingQuestionView, reply: ReplyParts): { answer: QuestionAnswerData } | { error: string } {
	const { qd, spec } = view;
	const text = reply.text?.trim() ?? "";
	const req: AnswerRequest = {
		dontKnow: reply.dontKnow === true,
		thinking: reply.thinking?.trim() || undefined,
		// The desktop slider makes 50 a visible choice; a chat client has no slider,
		// so only a confidence the learner actually stated is sent.
		confidence: qd.kind === "quiz" ? reply.confidence : undefined,
	};
	if (req.dontKnow) return { answer: buildAnswer(qd, req, view.tool) };
	const type = spec?.answerType;
	if (type === "numeric") {
		const m = /^\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*(.*)$/.exec(text.replace(/，/g, ","));
		if (!m) return { error: "没认出数值，请写成“3.5”或“3.5 MPa”这样。" };
		req.numericValue = Number(m[1]);
		if (m[2]!.trim()) req.unit = m[2]!.trim();
	} else if (type === "ordering") {
		const picked = text.split(SPLIT).filter(Boolean).map((token) => pickOption(qd.options, token));
		if (picked.some((o) => !o)) return { error: `请按顺序写出 1 到 ${qd.options.length} 的编号，比如“3,1,2”。` };
		req.orderedValues = picked.map((o) => o!.value);
	} else if (type === "matching") {
		const left = normalizeOptions(spec!.leftOptions);
		const right = rightOptionsShown(view);
		req.matches = [...text.matchAll(/(\d+)\s*[-—–:：→>=]*\s*([A-Za-z])/g)].map((m) => ({
			left: left[Number(m[1]) - 1]?.value ?? "", right: right[m[2]!.toUpperCase().charCodeAt(0) - 65]?.value ?? "",
		}));
	} else if (type === "fill_blanks") {
		const blanks = spec!.blanks ?? [];
		const named = [...text.matchAll(/空?\s*(\d+)\s*[:：=]\s*([^;；\n]+)/g)];
		const values = named.length > 0
			? blanks.map((b) => named.find((m) => m[1] === b.id)?.[2]?.trim() ?? "")
			: text.split(/[;；\n]+/).map((v) => v.trim());
		req.blanks = blanks.map((b, i) => ({ id: b.id, value: values[i] ?? "" }));
	} else if (type === "sketch") {
		if (!reply.photo) return { error: "画图题需要学习者画的图：用 image_base64（和 image_mime_type）把图片传进来；拿不到图片可以 skip 这题。" };
		req.sketch = { mimeType: reply.photo.mimeType, data: reply.photo.data, width: 0, height: 0 };
		if (text) req.text = text;
	} else if (type === "spoken") {
		// Words from a chat client ride the desktop's typed channel (no audio here).
		req.spoken = reply.spoken ?? { transcript: text, via: "typed" };
	} else if (type === "short_text" || type === "formula" || type === "code") {
		req.text = text;
	} else if (qd.options.length > 0) {
		const tokens = qd.mode === "multi-select" ? text.split(SPLIT).filter(Boolean) : [text];
		const picked = tokens.map((token) => pickOption(qd.options, token));
		if (picked.every((o) => o)) req.values = picked.map((o) => o!.value);
		else if (qd.kind === "ask") req.other = text;
		else return { error: `没对上选项，请回编号（1 到 ${qd.options.length}）。` };
	} else {
		req.text = text;
	}
	if (qd.kind === "quiz" && spec && !isAnswerReady(spec, req)) {
		return { error: type === "numeric" && spec.unit ? "这道题要写单位。" : "答案还不完整，请按题目下面的“怎么答”再写一遍。" };
	}
	if (qd.kind !== "quiz" && !text && !req.values?.length) return { error: "回答是空的。" };
	return { answer: buildAnswer(qd, req, view.tool) };
}

export function skipAnswer(view: PendingQuestionView): QuestionAnswerData {
	return dismissedAnswer(toolQuestionKind(view.tool), view.qd.question);
}

/** What the desktop's answered card tells the learner right after submitting. */
export function answeredFeedback(view: PendingQuestionView, answer: QuestionAnswerData): string {
	if (answer.dismissed) return "已跳过这道题。";
	if (answer.dontKnow) return "已记下“不知道”。";
	if (answer.kind !== "quiz") return "已提交，老师会接着回应。";
	const type = view.spec?.answerType;
	if (type === "spoken") {
		const spoken = answer.spoken;
		if (spoken?.via !== "speech") return "已提交（按文字提交，没有发音评分），老师会点评。";
		const lines = [`听到的是：${spoken.transcript}`];
		const weak = spoken.assessment?.weakWords?.filter((w) => w.score < 70) ?? [];
		if (spoken.assessment?.scoringMode === "phoneme-gop" && weak.length > 0) lines.push(`发音偏弱的词：${weak.map((w) => `${w.word}（${Math.round(w.score)}）`).join("、")}`);
		lines.push("已提交，老师会点评。");
		return lines.join("\n");
	}
	if (type === "sketch" || type === "short_text" || type === "formula" || type === "code") return "已提交，老师会对照参考答案点评。";
	const predict = answer.questionType === "predict";
	const lines: string[] = [];
	if (answer.assessment && type !== "multi") {
		lines.push(answer.correct ? "✔ 答对了。" : `✘ 得分 ${answer.assessment.score}/${answer.assessment.maxScore}。`);
		if (!answer.correct && answer.committed) lines.push(`正确答案：${answer.committed}`);
	} else {
		lines.push(answer.correct ? "✔ 答对了。" : "✘ 不对。");
		if (!answer.correct && answer.correctIndices?.length) {
			lines.push(`正确答案：${answer.correctIndices.map((i) => `${i}. ${view.qd.options[i - 1]?.label ?? ""}`).join("；")}`);
		}
	}
	if (!predict && answer.explanation) lines.push("", answer.explanation);
	return lines.join("\n");
}

/** The active practice problem (worked by thinking text, not a question card). */
export function activeProblem(messages: readonly LhMessage[]): { toolCallId: string } | null {
	return activeProblemOf(messages);
}
