"use client";
import { useT, englishT, type T } from "@/lib/i18n";

import { ChevronRight } from "lucide-react";
import { useMemo, useState, type KeyboardEvent } from "react";
import type { ArtifactPartProps, LhViewPart } from "@/src/core";
import { storedReadContent, toolResultImages } from "../stored-read-images";
import { SubmittedImages } from "../submitted-images";

/**
 * The generic tool-call card (sources v1, 2026-09-19): a quiet, collapsed
 * one-liner per synchronous tool call — the tool name plus the headline
 * argument — expandable to the full input and output. Saved READ tool calls
 * also preview attached raster images when expanded.
 */

type ToolCallPart = ArtifactPartProps["part"] & Pick<LhViewPart, "errorText">;

/** The collapsed headline argument per tool: path for read/ls/show_image, pattern for
 *  find/grep — shown as given, never resolved (the absolute path lands in
 *  the expanded view when present in the output). */
function headlineArg(tool: string, input: unknown): string {
	const inp = (input ?? {}) as Record<string, unknown>;
	if (tool === "read" || tool === "ls" || tool === "show_image") {
		const p = typeof inp.path === "string" && inp.path.length > 0 ? inp.path : "~";
		return p;
	}
	if (typeof inp.pattern === "string") return inp.pattern;
	if (tool === "list_propositions" && typeof inp.session === "string" && inp.session.length > 0) {
		return inp.session;
	}
	return "";
}

/** Render a tool result body without interpreting output text as an image. */
function outputText(output: unknown, t: T = englishT): string | null {
	if (output == null) return null;
	if (typeof output === "string") return output;
	if (typeof output === "object" && "text" in (output as Record<string, unknown>)) {
		const o = output as { text?: unknown; images?: unknown[] };
		const text = typeof o.text === "string" ? o.text : null;
		const n = Array.isArray(o.images) ? o.images.length : 0;
		return n > 0 ? `${text ?? ""}\n${t("graph.images.attached", { n })}`.trim() : text;
	}
	try {
		return JSON.stringify(output, null, 2);
	} catch {
		return String(output);
	}
}

/** What the agent did, in the learner's words. Unknown tools fall back to
 *  their id with the underscores opened up. */
export function toolLabel(tool: string, t: T): string {
	switch (tool) {
		case "list_teaching_priorities": return t("main.tool.list_teaching_priorities");
		case "list_sessions": return t("main.tool.list_sessions");
		case "list_propositions": return t("main.tool.list_propositions");
		case "find_candidates": return t("main.tool.find_candidates");
		case "search_graph": return t("main.tool.search_graph");
		case "query_sessions": return t("main.tool.query_sessions");
		case "show_source_figure": return t("main.tool.show_source_figure");
		case "show_image": return t("main.tool.show_image");
		case "update_lesson_memory": return t("main.tool.update_lesson_memory");
		case "plan_init": return t("main.tool.plan_init");
		case "probe_done": return t("main.tool.probe_done");
		case "web_fetch_pdf": return t("main.tool.web_fetch_pdf");
		case "pdf_info": return t("main.tool.pdf_info");
		case "pdf_extract": return t("main.tool.pdf_extract");
		case "pdf_search": return t("main.tool.pdf_search");
		case "pdf_render": return t("main.tool.pdf_render");
		case "research": return t("main.tool.research");
		case "demo": return t("main.tool.demo");
		case "visual": return t("main.tool.visual");
		case "pdf": return t("main.tool.pdf");
		case "problem": return t("main.tool.problem");
		case "conclude": return t("main.tool.conclude");
		case "send_to_user": return t("main.tool.send_to_user");
		case "quiz": return t("main.tool.quiz");
		case "probe": return t("main.tool.probe");
		case "recall": return t("main.tool.recall");
		case "explain": return t("main.tool.explain");
		case "ask_user_question": return t("main.tool.ask_user_question");
		case "read": return t("shell.tool.read");
		case "ls": return t("shell.tool.ls");
		case "find": return t("shell.tool.find");
		case "grep": return t("shell.tool.grep");
		case "web_search": return t("shell.tool.web_search");
		case "web_fetch": return t("shell.tool.web_fetch");
		case "micro_lab": return t("shell.tool.micro_lab");
		case "illustrate": return t("shell.tool.illustrate");
		default: return tool.replace(/_/g, " ");
	}
}

/** Tab remains the app's field-cycle shortcut. Walk the opened READ previews
 * locally from its summary instead, without sending keys to a waiting check. */
function readTraceKey(event: KeyboardEvent<HTMLDetailsElement>) {
	if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
	const summary = event.currentTarget.querySelector("summary");
	if (!summary) return;
	const controls = [summary, ...event.currentTarget.querySelectorAll("button")];
	const index = controls.findIndex(control => control === event.target);
	if (index < 0) return;
	if (event.key === "Enter" || event.key === " ") {
		event.stopPropagation();
		return;
	}
	if (controls.length === 1 || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
	event.preventDefault();
	event.stopPropagation();
	controls[index + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
}

export function ToolCallCard({ part }: ArtifactPartProps) {
	const tool = part.type.replace(/^tool-/, "");
	const arg = headlineArg(tool, part.input);
	return <ToolCallTrace key={tool === "read" ? JSON.stringify([part.toolCallId, arg]) : undefined} part={part} tool={tool} arg={arg} />;
}

function ToolCallTrace({ part: p, tool, arg }: { part: ToolCallPart; tool: string; arg: string }) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const failed = p.state === "output-error" || typeof p.errorText === "string";
	const readContent = tool === "read" && !failed && p.state === "output-available" ? storedReadContent(p) : undefined;
	const hasReadImage = Array.isArray(readContent) && readContent.some(block => block?.type === "image");
	const images = useMemo(() => open ? toolResultImages(readContent) : [], [open, readContent]);
	const filename = arg && arg !== "~" ? arg.split(/[\\/]/).pop() || t("graph.image") : t("graph.image");
	const out = outputText(p.output, t) ?? (images.length > 0
		? readContent?.flatMap(block => block?.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n") || null
		: null);
	return (
		<details
			data-testid="tool-call-card"
			data-tool={tool}
			className="group my-1 w-full max-w-2xl select-none"
			onToggle={tool === "read" ? (event) => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); } : undefined}
			onKeyDown={hasReadImage ? readTraceKey : undefined}
		>
			<summary
				aria-keyshortcuts={images.length > 0 ? "ArrowDown ArrowUp" : undefined}
				className="flex cursor-pointer list-none items-center gap-2 text-xs text-muted-foreground [&::-webkit-details-marker]:hidden"
			>
				<span className={`font-medium tracking-wide ${failed ? "text-error" : ""}`}>
					{toolLabel(tool, t)}
					{failed ? ` · ${t("shell.tool.failed")}` : ""}
				</span>
				{arg && <span className="truncate">{arg}</span>}
				<ChevronRight className="size-3 shrink-0 opacity-50 transition-transform group-open:rotate-90" />
			</summary>
			<div className="mt-2 space-y-2 rounded-xl border bg-card p-3 text-xs">
				{p.input != null && (
					<div>
						<div className="mb-1 font-medium uppercase tracking-wide text-muted-foreground">
							{t("graph.input")}
						</div>
						<pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed">
							{JSON.stringify(p.input, null, 2)}
						</pre>
					</div>
				)}
				{typeof p.errorText === "string" ? (
					<div>
						<div className="mb-1 font-medium uppercase tracking-wide text-muted-foreground">
							{t("graph.error")}
						</div>
						<pre className="whitespace-pre-wrap break-all font-mono text-[11px] text-error">
							{p.errorText}
						</pre>
					</div>
				) : (out != null || images.length > 0) ? (
					<div className="space-y-2">
						<div className="mb-1 font-medium uppercase tracking-wide text-muted-foreground">
							{t("graph.output")}
						</div>
						{images.length > 0 && (
							<SubmittedImages
								images={images}
								labels={images.map((_, index) => images.length > 1 ? `${filename} (${index + 1})` : filename)}
							/>
						)}
						{out != null && (
							<pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed">
								{out}
							</pre>
						)}
					</div>
				) : (
					p.state !== "output-available" && (
						<div className="text-muted-foreground italic">{t("graph.running2")}</div>
					)
				)}
			</div>
		</details>
	);
}
