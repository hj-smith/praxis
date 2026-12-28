import { quoteFilePath } from "./file-paths.ts";
import type { GraphContextPick } from "./native-messages.ts";

interface SourceStudyOpening {
	name: string;
	attachment?: string;
	chapter?: string;
	propositions: readonly GraphContextPick[];
	reviewCount?: number;
	blindCount?: number;
	pacing?: "fast" | "standard" | "deep";
	probe?: { min: number; max: number; chapters: string[]; guide?: string[] };
}

export function sourceStudyOpening({ name, attachment, chapter, propositions, reviewCount = 0, blindCount = 0, pacing = "standard", probe }: SourceStudyOpening) {
	const scope = chapter ? `《${name}》 · ${chapter}` : `《${name}》`;
	const grounded = attachment
		? `优先使用会话带入的证据。需要核实时，只读原文 ${quoteFilePath(attachment)} 中与当前一题或知识点有关的段落、图表和数值。`
		: "根据会话带入的原文知识点出题和讲解，证据不足时说明缺哪项数据。";
	const names = (picks: readonly GraphContextPick[]) => picks.map(({ name }) => name).join("；");
	if (probe) {
		if (probe.max === 1 && propositions.length === 1) {
			const point = propositions[0]!;
			return [
				`给我做${scope}的单点摸底。只测「${point.name}」，换一个条件，直接出一道能判分的 probe 题卡。`,
				`将 sourceNodeId 设为 ${point.id}。题面不显示编号，答完讲清判断依据，提示我返回资料学习页。`,
				grounded,
			].join("\n");
		}
		const count = probe.min === probe.max ? String(probe.min) : `${probe.min}–${probe.max}`;
		return [
			`给我做${scope}的${chapter ? "单章" : "整份快速"}摸底，共 ${count} 题。直接出第一题，不需要先问学习目标或讲定义。每轮只发一张可作答的 probe 题卡。`,
			chapter ? "先测本章覆盖面最大的核心结论，再查关键前提和工程应用。"
				: `沿原文章节优先各出一道核心结论题（${probe.chapters.join("、")}）。答对跳到下一章；答错优先用本章的一道前提题定位，给后续章核心结论题留出题量。`,
			...(probe.guide?.length ? [`摸底题纲（章名 → 该章首题目标）：${probe.guide.join("；")}。`] : []),
			probe.max >= 3 ? "前 3 题依次用条件扰动预测、因果链补全、找茬排错，后续穿插跨章权衡。条件扰动改一个工艺或分子条件，将结论与理由组合成可判分的选项，两者都对才算对；因果链补全用排序或填空补出 1–2 步关键机制，可补一句理由；找茬要求定位错误并解释；跨章权衡要求用不同章的证据说明工艺取舍。"
				: "出一道条件扰动预测题。改变一个条件，把结果与理由组合成可判分的选项，两者都对才算对。",
			"答错只追问一层，只给一个最小反例或原文数字，不提前公布答案。追问仍错或我选卡住了，马上简短讲明错因和缺失前提，再继续；不要再追问。摸底结束时概括各章答过的结论和缺口，未测的章节留空，提示我返回资料学习页。",
			"为每道题把实际考查的知识点 ID 写进 probe 的 sourceNodeId（取自会话带入的知识点），题面只显示自然语言。",
			grounded,
		].join("\n");
	}
	const pace = { fast: "速通", deep: "精学", standard: "标准" }[pacing ?? "standard"];
	const pointLimit = pacing === "fast" ? 3 : pacing === "deep" ? 8 : 4;
	return [
		`继续学${scope}，本节只围绕会话带入的 ${Math.min(propositions.length, pointLimit)} 个知识点，采用${pace}节奏。`,
		"直接切入本节核心结论，不先安排复习热身。按专家复盘口吻讲：一般经验怎么看 → 报告的证据（原文图表数值）→ 哪个假设最脆弱。背景点一句话确认，不展开术语科普。",
		blindCount ? `重点补这 ${blindCount} 个盲区：${names(propositions.slice(0, blindCount))}。` : "根据会话中的作答结果讲清需要补的前提。",
		"保留至少一道应用或预测题确认理解，结束时提示我返回资料学习页。题目的 probe.sourceNodeId、计划节点与 quiz.nodeId 均使用所测知识点在会话中的 ID，题面只写自然语言。",
		grounded,
	].join("\n");
}
