"use client";

import { useMemo, type ReactNode } from "react";
import { CheckCircle2Icon, CircleDashedIcon, CircleDotIcon } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { repairMathForDisplay, type LhViewMessage } from "@/src/core";
import { MessageResponse } from "@/components/ai-elements/message";
import type { GraphContextData } from "@/components/graph-context-card";

const COPY = {
	en: {
		heading: "Practice scope & progression",
		stageWorked: "Worked example",
		stageCompletion: "Guided completion",
		stageIndependent: "Independent",
		problems: "Problems in session",
		noProblems: "First problem is being prepared…",
		active: "Current",
		solved: "Solved",
		concluded: "Done",
		propositions: "Propositions in scope",
		chains: "Reasoning chains",
		reveal: "Show statements and chains (gives answers away — answer first)",
		modes: {
			worked: "Worked",
			completion: "Completion",
			recall: "Recall",
			discrimination: "Discrimination",
			composition: "Composition",
			scene: "Scene",
		} as Record<string, string>,
	},
	"zh-CN": {
		heading: "练习范围与进度",
		stageWorked: "例题拆解",
		stageCompletion: "补全过渡",
		stageIndependent: "独立解题",
		problems: "本节题单",
		noProblems: "正在准备第一道练习题…",
		active: "当前作答",
		solved: "已解出",
		concluded: "已完成",
		propositions: "本节覆盖命题",
		chains: "关联推理链",
		reveal: "展开内容和推理链（会透露答案，先作答再看）",
		modes: {
			worked: "例题拆解",
			completion: "步骤补全",
			recall: "主动提取",
			discrimination: "辨析对比",
			composition: "综合应用",
			scene: "情景对话",
		} as Record<string, string>,
	},
};

const INLINE_MATH_COMPONENTS = {
	p: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
};

const BARE_TEX_FRAGMENT_RE =
	/(?:\b\d+(?:\.\d+)?\s*(?:\\\s*)?\^\s*\{?\s*\\circ\s*\}?\s*(?:\\text\s*\{[A-Za-z]+\}|[CFK])?|\\(?:text|mathrm|mathbf|Delta|kappa|alpha|beta|gamma|sigma|lambda|mu|nu|omega|tau|eta|theta|phi|psi|rho|pi|frac|sqrt|ddagger|dagger|circ|gg|ll|approx|leq?|geq?|neq?|pm|times|cdot|to|rightarrow|leftrightarrow|rightleftharpoons|Rightarrow|infty|partial|nabla)\b(?:[A-Za-z0-9_{}^\\+\-*/=<>().,\s]*?(?=[，。！？；：、（）【】《》「」\u4e00-\u9fff]|$)))/g;

function wrapStrayBareTex(prose: string): string {
	if (!prose.includes("\\")) return prose;
	return prose.replace(BARE_TEX_FRAGMENT_RE, (match) => {
		const trimmed = match.trim();
		if (!trimmed || !/\\[A-Za-z]/.test(trimmed)) return match;
		const lead = /^\s*/.exec(match)?.[0] ?? "";
		const tail = /\s*$/.exec(match)?.[0] ?? "";
		return `${lead}$${trimmed}$${tail}`;
	});
}

function cleanProseFragment(prose: string): string {
	const stripped = prose
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/\*([^*]+)\*/g, "$1")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/\s+/g, " ");
	return wrapStrayBareTex(stripped);
}

/**
 * Compact inline problem summary that preserves `$...$` math spans (and repairs
 * bare formulas / overescaped TeX) while stripping block Markdown chrome and
 * truncating safely without ever slicing through the middle of a math span.
 */
export function mathSafeProblemSummary(raw: string, maxChars = 110): string {
	const repaired = repairMathForDisplay(raw);
	const strippedBlocks = repaired
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/^#{1,6}\s+/gm, "")
		.replace(/^\s*\|.*\|\s*$/gm, " ")
		.replace(/^\s*>\s?/gm, "")
		.replace(/^\s*[-*+]\s+/gm, "")
		.replace(/\$\$([\s\S]*?)\$\$/g, (_m, body: string) => `$${body.replace(/\s+/g, " ").trim()}$`)
		.replace(/\\\[([\s\S]*?)\\\]/g, (_m, body: string) => `$${body.replace(/\s+/g, " ").trim()}$`)
		.replace(/\\\(([\s\S]*?)\\\)/g, (_m, body: string) => `$${body.replace(/\s+/g, " ").trim()}$`);

	// Split into alternating prose and inline `$...$` math tokens.
	const tokens: Array<{ kind: "prose" | "math"; text: string; visibleLen: number }> = [];
	const mathRe = /\$([^$\n]+)\$/g;
	let cursor = 0;
	let m: RegExpExecArray | null;
	while ((m = mathRe.exec(strippedBlocks)) !== null) {
		if (m.index > cursor) {
			const cleaned = cleanProseFragment(strippedBlocks.slice(cursor, m.index));
			if (cleaned) tokens.push({ kind: "prose", text: cleaned, visibleLen: cleaned.length });
		}
		const body = m[1]!.replace(/\s+/g, " ").trim();
		if (body) {
			const visibleApprox = Math.max(1, body.replace(/\\[A-Za-z]+|[{}^_\\]/g, "").trim().length);
			tokens.push({ kind: "math", text: `$${body}$`, visibleLen: visibleApprox });
		}
		cursor = m.index + m[0].length;
	}
	if (cursor < strippedBlocks.length) {
		const cleaned = cleanProseFragment(strippedBlocks.slice(cursor));
		if (cleaned) tokens.push({ kind: "prose", text: cleaned, visibleLen: cleaned.length });
	}

	let out = "";
	let used = 0;
	let truncated = false;
	for (const token of tokens) {
		if (token.kind === "math") {
			if (used + token.visibleLen > maxChars && used > 0) {
				truncated = true;
				break;
			}
			out += token.text;
			used += token.visibleLen;
			continue;
		}
		const remaining = maxChars - used;
		if (remaining <= 0) {
			if (token.text.trim()) truncated = true;
			break;
		}
		if (token.text.length <= remaining) {
			out += token.text;
			used += token.text.length;
		} else {
			out += token.text.slice(0, remaining).trimEnd();
			used = maxChars;
			truncated = true;
			break;
		}
	}

	const finalText = out.replace(/\s+/g, " ").trim();
	if (!finalText) return plainMarkdownSummary(raw).slice(0, maxChars);
	return truncated ? `${finalText}…` : finalText;
}

function InlineMathText({ text, className }: { text: string; className?: string }) {
	const repaired = repairMathForDisplay(text);
	if (!/[$\\]/.test(repaired)) {
		return <span className={className}>{repaired}</span>;
	}
	return (
		<span className={className}>
			<MessageResponse
				mode="static"
				components={INLINE_MATH_COMPONENTS}
				className="inline !size-auto !text-[length:inherit] !leading-[inherit] [&_.katex]:text-[0.95em]"
			>
				{repaired}
			</MessageResponse>
		</span>
	);
}

export function plainMarkdownSummary(raw: string): string {
	if (typeof raw !== "string") return String(raw ?? "");
	const cleaned = raw
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/^#{1,6}\s+/gm, "")
		.replace(/^\s*\|.*\|\s*$/gm, " ")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/\*([^*]+)\*/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned || raw.trim();
}

export function practicePanelAvailable(messages: readonly LhViewMessage[], kind?: "teach" | "practice"): boolean {
	if (kind === "practice") return true;
	for (const m of messages) {
		for (const p of m.parts) {
			if (p.type === "data-graph-context" && !("recallResults" in ((p as { data?: object }).data ?? {}))) {
				return true;
			}
		}
	}
	return false;
}

export function PracticeWindow({ messages }: { messages: readonly LhViewMessage[] }) {
	const { locale } = useI18n();
	const copy = COPY[locale];

	const { propositions, chains, problems, currentStage } = useMemo(() => {
		let propsList: GraphContextData["propositions"] = [];
		let chainList: string[] = [];
		const posed: Array<{
			id: string;
			index: number;
			mode: string;
			summary: string;
			status: "active" | "solved" | "concluded";
		}> = [];

		for (const m of messages) {
			for (const part of m.parts) {
				if (part.type === "data-graph-context") {
					const data = (part as { data?: GraphContextData & { recallResults?: unknown } }).data;
					if (data && !("recallResults" in data) && Array.isArray(data.propositions)) {
						propsList = data.propositions;
						chainList = Array.isArray(data.chains) ? data.chains : [];
					}
				} else if (part.type === "tool-problem") {
					const tp = part as { toolCallId: string; input?: { statement?: string; mode?: string } };
					const mode = typeof tp.input?.mode === "string" ? tp.input.mode : "recall";
					const statement = typeof tp.input?.statement === "string" ? tp.input.statement : "";
					posed.push({
						id: tp.toolCallId,
						index: posed.length + 1,
						mode,
						summary: mathSafeProblemSummary(statement, 110),
						status: "active",
					});
				} else if (part.type === "tool-conclude") {
					const tc = part as { input?: { outcome?: string } };
					const lastActive = [...posed].reverse().find((item) => item.status === "active");
					if (lastActive) {
						lastActive.status =
							tc.input?.outcome === "solved" || tc.input?.outcome === "solvedWithHints"
								? "solved"
								: "concluded";
					}
				}
			}
		}

		const latestMode = posed.at(-1)?.mode;
		const stage: "worked" | "completion" | "independent" =
			latestMode === "worked"
				? "worked"
				: latestMode === "completion"
					? "completion"
					: posed.length > 0
						? "independent"
						: "worked";

		return {
			propositions: propsList,
			chains: chainList,
			problems: posed,
			currentStage: stage,
		};
	}, [messages]);

	const stages = [
		{ id: "worked", label: copy.stageWorked },
		{ id: "completion", label: copy.stageCompletion },
		{ id: "independent", label: copy.stageIndependent },
	] as const;

	return (
		<div className="lh-plan-panel" data-testid="practice-scope-panel">
			<div className="lh-plan-heading">
				<h2>{copy.heading}</h2>
			</div>

			<div className="grid grid-cols-3 gap-1 rounded-md border border-border bg-muted/30 p-1 text-center text-xs">
				{stages.map((s, idx) => {
					const active = s.id === currentStage;
					return (
						<div
							key={s.id}
							className={`rounded px-2 py-1.5 font-medium transition-colors ${
								active
									? "bg-[var(--lh-course-surface)] text-[var(--lh-course-ink)]"
									: "text-muted-foreground"
							}`}
						>
							<span className="mr-1 tabular-nums">{idx + 1}.</span>
							{s.label}
						</div>
					);
				})}
			</div>

			<div className="border-t border-border pt-3">
				<div className="mb-2 flex items-center justify-between text-xs font-semibold text-foreground">
					<span>{copy.problems}</span>
					<span className="text-muted-foreground tabular-nums">{problems.length}</span>
				</div>
				{problems.length === 0 ? (
					<p className="text-xs text-muted-foreground">{copy.noProblems}</p>
				) : (
					<ol className="divide-y divide-border border-y border-border">
						{problems.map((p) => (
							<li key={p.id} className="flex items-start gap-2 py-2 text-xs">
								{p.status === "solved" ? (
									<CheckCircle2Icon className="mt-0.5 size-3.5 shrink-0 text-[var(--lh-success)]" aria-hidden="true" />
								) : p.status === "active" ? (
									<CircleDotIcon className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden="true" />
								) : (
									<CircleDashedIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
								)}
								<div className="min-w-0 flex-1">
									<div className="flex items-center justify-between gap-2">
										<span className="font-medium text-foreground tabular-nums">
											#{p.index} · {copy.modes[p.mode] ?? p.mode}
										</span>
										<span
											className={`shrink-0 text-xs font-medium ${
												p.status === "active"
													? "text-primary"
													: p.status === "solved"
														? "text-[var(--lh-success)]"
														: "text-muted-foreground"
											}`}
										>
											{p.status === "active" ? copy.active : p.status === "solved" ? copy.solved : copy.concluded}
										</span>
									</div>
									{p.summary && (
										<div className="mt-0.5 line-clamp-2 leading-relaxed text-muted-foreground" data-testid="practice-problem-summary">
											<InlineMathText text={p.summary} />
										</div>
									)}
								</div>
							</li>
						))}
					</ol>
				)}
			</div>

			{propositions.length > 0 && (
				<div className="border-t border-border pt-3">
					<div className="mb-2 flex items-center justify-between text-xs font-semibold text-foreground">
						<span>{copy.propositions}</span>
						<span className="text-muted-foreground tabular-nums">{propositions.length}</span>
					</div>
					<ol className="divide-y divide-border border-y border-border">
						{propositions.map((prop, idx) => (
							<li key={prop.id} className="py-1.5 text-xs font-medium text-foreground">
								<span className="mr-1.5 text-muted-foreground tabular-nums">{idx + 1}.</span>
								<InlineMathText text={prop.name} />
							</li>
						))}
					</ol>
					{/* Names only: the statements and chains are the answers to the problems being posed. */}
					<details className="mt-2 text-xs" data-testid="practice-scope-reveal">
						<summary className="cursor-pointer text-muted-foreground hover:text-foreground">{copy.reveal}</summary>
						<ol className="mt-2 space-y-1.5 text-muted-foreground">
							{propositions.map((prop, idx) => (
								<li key={prop.id} className="leading-relaxed">
									<span className="mr-1.5 tabular-nums">{idx + 1}.</span><InlineMathText text={prop.statement} />
								</li>
							))}
						</ol>
						{chains.length > 0 && (
							<>
								<div className="mt-3 mb-1.5 font-semibold text-foreground">{copy.chains}</div>
								<ul className="space-y-1.5 text-muted-foreground">
									{chains.map((chain, i) => (
										<li key={i} className="rounded border border-border/70 bg-muted/20 px-2.5 py-1.5 leading-relaxed">
											<InlineMathText text={chain} />
										</li>
									))}
								</ul>
							</>
						)}
					</details>
				</div>
			)}
		</div>
	);
}
