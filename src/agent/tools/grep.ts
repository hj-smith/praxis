import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";
import {
	capOutput,
	formatPathError,
	formatSize,
	GREP_MAX_LINE_LENGTH,
	isBinaryFile,
	matchGlob,
	MAX_OUTPUT_BYTES,
	sourceSearchRoots,
	truncateGrepLine,
	walkFiles,
	WALK_TIMEOUT_MS,
} from "./fs-shared.ts";
import { resolvePolicy } from "./file-access.ts";

/**
 * The grep tool — sources v1 (2026-09-19): pure-Node streaming scan.
 * Streams files line-by-line (no 2MB file cap), reports unreadable paths,
 * centers long-line excerpts around matches, and supports output offset.
 * Read-only by construction.
 */

const DEFAULT_LIMIT = 100;

const grepInput = Type.Object({
	pattern: Type.String({ minLength: 1, description: "Search pattern (regex or literal string)" }),
	path: Type.Optional(
		Type.String({ description: "Directory or file to search. Default: home when unrestricted, all allowed folders when restricted. Explicit relative paths are home-relative." }),
	),
	glob: Type.Optional(Type.String({ description: "Filter files by glob pattern, e.g. '*.ts' or '**/*.spec.ts'" })),
	ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search (default: false)" })),
	literal: Type.Optional(
		Type.Boolean({ description: "Treat pattern as literal string instead of regex (default: false)" }),
	),
	context: Type.Optional(
		Type.Integer({ minimum: 0, description: "Number of lines to show before and after each match (default: 0)" }),
	),
	limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of matches to return (default: 100)" })),
	offset: Type.Optional(Type.Integer({ minimum: 0, description: "Output line offset for continuing byte-capped results (default: 0)" })),
});

async function scanFileStreaming(
	filePath: string,
	rel: string,
	regex: RegExp,
	contextValue: number,
	remainingLimit: number,
	signal: AbortSignal | undefined,
	scanDeadline: number,
): Promise<{
	outLines: string[];
	matchCount: number;
	limitReached: boolean;
	linesTruncated: boolean;
	aborted: boolean;
	timedOut: boolean;
}> {
	const outLines: string[] = [];
	let matchCount = 0;
	let limitReached = false;
	let linesTruncated = false;
	let aborted = false;
	let timedOut = false;

	const beforeBuf: Array<{ lineNo: number; text: string }> = [];
	let pendingAfter = 0;
	let lineNo = 0;

	const stream = fsSync.createReadStream(filePath, { encoding: "utf-8" });
	const rl = createInterface({ input: stream, crlfDelay: Infinity });

	const onAbort = () => {
		aborted = true;
		rl.close();
		stream.destroy();
	};
	signal?.addEventListener("abort", onAbort, { once: true });

	try {
		for await (const rawLine of rl) {
			if (signal?.aborted) {
				aborted = true;
				break;
			}
			if (Date.now() > scanDeadline) {
				timedOut = true;
				break;
			}
			lineNo++;
			const match = regex.exec(rawLine);
			if (match) {
				if (matchCount >= remainingLimit) {
					limitReached = true;
					break;
				}
				matchCount++;
				for (const prev of beforeBuf) {
					const { text, wasTruncated } = truncateGrepLine(prev.text);
					if (wasTruncated) linesTruncated = true;
					outLines.push(`${rel}-${prev.lineNo}- ${text}`);
				}
				beforeBuf.length = 0;
				const { text, wasTruncated } = truncateGrepLine(rawLine, match.index);
				if (wasTruncated) linesTruncated = true;
				outLines.push(`${rel}:${lineNo}: ${text}`);
				pendingAfter = contextValue;
			} else if (pendingAfter > 0) {
				const { text, wasTruncated } = truncateGrepLine(rawLine);
				if (wasTruncated) linesTruncated = true;
				outLines.push(`${rel}-${lineNo}- ${text}`);
				pendingAfter--;
			} else if (contextValue > 0) {
				beforeBuf.push({ lineNo, text: rawLine });
				if (beforeBuf.length > contextValue) beforeBuf.shift();
			}
		}
	} finally {
		signal?.removeEventListener("abort", onAbort);
		rl.close();
		stream.destroy();
	}

	return { outLines, matchCount, limitReached, linesTruncated, aborted, timedOut };
}

export const grepTool: AgentTool<typeof grepInput> = {
	name: "grep",
	label: "grep",
	description: `Search file contents for a pattern. Returns matching lines with file paths and line numbers; default searches of allowed folders use absolute paths. Use ls without a path to discover allowed roots. Ignores node_modules, .git, and Library directories, and skips known sensitive locations (e.g. ~/.ssh, ~/.aws, ~/.claude, browser profiles and LearnHarness credential stores), plus .env/.env.* files. Streams large files without a file-size cap. Output is paginated to ${DEFAULT_LIMIT} matches or ${formatSize(MAX_OUTPUT_BYTES)} (use offset to continue). Long lines are windowed to ${GREP_MAX_LINE_LENGTH} chars around the match.`,
	parameters: grepInput,
	execute: serverExecute("grep", grepInput, async (input, ctx) => {
		if (ctx?.signal?.aborted) return "Operation aborted";
		const policy = resolvePolicy();
		const { roots, notices, multiRoot } = sourceSearchRoots(input.path, policy);

		const regex = new RegExp(
			input.literal ? input.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : input.pattern,
			input.ignoreCase ? "i" : undefined,
		);
		const contextValue = input.context && input.context > 0 ? input.context : 0;
		const effectiveLimit = Math.max(1, input.limit ?? DEFAULT_LIMIT);

		// One collection budget for the entire union, not 10s per root.
		const files: { filePath: string; searchPath: string; isDirectory: boolean }[] = [];
		const readErrors: string[] = [];
		const deadline = Date.now() + WALK_TIMEOUT_MS;
		let timedOut = false;
		let aborted = false;
		for (const searchPath of roots) {
			let stat;
			try { stat = await fs.stat(searchPath); }
			catch (error) { throw formatPathError(searchPath, error); }
			const isDirectory = stat.isDirectory();
			if (!isDirectory) files.push({ filePath: searchPath, searchPath, isDirectory });
			else {
				const result = await walkFiles(searchPath, (filePath) => {
					if (input.glob && !matchGlob(path.relative(searchPath, filePath).split(path.sep).join("/"), input.glob)) return false;
					files.push({ filePath, searchPath, isDirectory });
					return false;
				}, ctx?.signal, { policy, deadline });
				for (const err of result.errors) readErrors.push(`${err.path}: ${err.error}`);
				timedOut ||= result.timedOut;
				aborted ||= result.aborted;
			}
			if (timedOut || aborted) break;
		}

		const outLines: string[] = [];
		let matchCount = 0;
		let limitReached = false;
		let linesTruncated = false;
		const scanDeadline = Date.now() + WALK_TIMEOUT_MS;
		let scanTimedOut = false;

		for (const { filePath, searchPath, isDirectory } of files) {
			if (ctx?.signal?.aborted) {
				aborted = true;
				break;
			}
			if (Date.now() > scanDeadline) {
				scanTimedOut = true;
				break;
			}
			if (matchCount >= effectiveLimit) {
				limitReached = true;
				break;
			}
			const rel = multiRoot ? filePath : isDirectory
				? path.relative(searchPath, filePath).split(path.sep).join("/")
				: path.basename(filePath);
			try {
				await fs.stat(filePath);
				if (await isBinaryFile(filePath)) continue;
				const scanned = await scanFileStreaming(
					filePath,
					rel,
					regex,
					contextValue,
					effectiveLimit - matchCount,
					ctx?.signal,
					scanDeadline,
				);
				outLines.push(...scanned.outLines);
				matchCount += scanned.matchCount;
				limitReached ||= scanned.limitReached;
				linesTruncated ||= scanned.linesTruncated;
				aborted ||= scanned.aborted;
				scanTimedOut ||= scanned.timedOut;
			} catch (error) {
				if (ctx?.signal?.aborted) {
					aborted = true;
					break;
				}
				readErrors.push(`${rel}: ${error instanceof Error ? error.message : String(error)}`);
			}
			if (limitReached || aborted || scanTimedOut) break;
		}

		if (readErrors.length > 0) {
			notices.push(`Skipped ${readErrors.length} unreadable path(s): ${readErrors.join("; ")}`);
		}

		const finish = (body: string): string => notices.length ? `${body}\n\n[${notices.join(". ")}]` : body;
		const outputOffset = input.offset ?? 0;
		if (aborted) {
			return finish(outLines.length > 0
				? `${capOutput(outLines, outputOffset).content}\n\n[search aborted — partial results]`
				: "Search aborted before any results.");
		}
		if (outLines.length === 0) {
			return finish(timedOut || scanTimedOut
				? `Search timed out after 10s with no matches yet. Narrow the search to a subdirectory.`
				: "No matches found");
		}
		if (outputOffset >= outLines.length) {
			return finish(`Offset ${outputOffset} is beyond end of results (${outLines.length} lines total).`);
		}
		const { content, truncated, nextOffset } = capOutput(outLines, outputOffset);
		if (limitReached || matchCount >= effectiveLimit) notices.push(`${effectiveLimit} matches limit reached`);
		if (linesTruncated) notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
		if (truncated && nextOffset !== null) notices.push(`${formatSize(MAX_OUTPUT_BYTES)} limit reached. Use offset=${nextOffset} to continue`);
		if (timedOut || scanTimedOut) notices.push("search timed out after 10s — partial results, narrow the directory");
		return finish(content);
	}),
};
