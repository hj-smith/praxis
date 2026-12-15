import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";
import { capOutput, formatPathError, formatSize, MAX_OUTPUT_BYTES, resolveSourcePath, sourceSearchRoots } from "./fs-shared.ts";
import { resolvePolicy } from "./file-access.ts";

/**
 * The ls tool — sources v1 (2026-09-19): a Node port of pi's
 * dist/core/tools/ls.js, home-anchored (fs-shared.ts). Schemas and the
 * output format are pi-verbatim; the only semantic deltas: the default
 * directory is the learner's home, and the path description says so.
 * Read-only by construction — readdir/stat only, no mutation APIs.
 */

const DEFAULT_LIMIT = 500;

const lsInput = Type.Object({
	path: Type.Optional(
		Type.String({ description: "Directory to list. Default: home when unrestricted, the allowed folder paths when restricted. Explicit relative paths are home-relative." }),
	),
	limit: Type.Optional(
		Type.Integer({ description: "Maximum number of entries to return (default: 500)" }),
	),
	offset: Type.Optional(
		Type.Integer({ minimum: 0, description: "Entry offset for continuing paginated listings (default: 0)" }),
	),
});

export const lsTool: AgentTool<typeof lsInput> = {
	name: "ls",
	label: "ls",
	description: `List directory contents, or list the allowed folder paths when restriction is enabled and no path is supplied. Inspect a listed folder by supplying its path. Returns entries sorted alphabetically, with '/' suffix for directories. Includes dotfiles. Output is paginated to ${DEFAULT_LIMIT} entries or ${formatSize(MAX_OUTPUT_BYTES)} (use offset to continue).`,
	parameters: lsInput,
	execute: serverExecute("ls", lsInput, async (input) => {
		const policy = resolvePolicy();
		const outputOffset = input.offset ?? 0;
		if (!input.path && policy.restricted) {
			const { roots, notices } = sourceSearchRoots(undefined, policy);
			const limit = Math.max(0, input.limit ?? DEFAULT_LIMIT);
			const slice = roots.slice(outputOffset, outputOffset + limit);
			const { content, truncated, nextOffset } = capOutput(["Allowed folders:", ...slice]);
			if (roots.length > outputOffset + limit) notices.push(`${limit} entries limit`);
			if (truncated && nextOffset !== null) notices.push(`${formatSize(MAX_OUTPUT_BYTES)} limit. Use offset=${outputOffset + Math.max(0, nextOffset - 1)} to continue`);
			return notices.length ? `${content}\n\n[${notices.join(". ")}]` : content;
		}
		const dirPath = resolveSourcePath(input.path, policy);

		let stat;
		try {
			stat = await fs.stat(dirPath);
		} catch (error) {
			throw formatPathError(dirPath, error);
		}
		if (!stat.isDirectory()) throw new Error(`Not a directory: ${dirPath}`);

		let entries: string[];
		try {
			entries = await fs.readdir(dirPath);
		} catch (e) {
			throw new Error(`Cannot read directory: ${(e as Error).message}`);
		}

		// pi: alphabetical, case-insensitive.
		entries.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

		const effectiveLimit = input.limit ?? DEFAULT_LIMIT;
		const lines: string[] = [];
		const entryErrors: string[] = [];
		let entryLimitReached = false;
		for (const entry of entries) {
			if (lines.length >= effectiveLimit + outputOffset) {
				entryLimitReached = true;
				break;
			}
			let fullPath: string;
			try {
				fullPath = policy.restricted ? resolveSourcePath(path.join(dirPath, entry), policy) : path.join(dirPath, entry);
			} catch (error) {
				// Policy denials (protected locations or symlinks escaping allowed folders) are silently filtered
				// so protected/outside paths are not leaked in directory listings.
				const msg = error instanceof Error ? error.message : String(error);
				if (!msg.startsWith("Access denied:")) {
					entryErrors.push(`${entry}: ${msg}`);
				}
				continue;
			}
			try {
				const entryStat = await fs.stat(fullPath);
				lines.push(entryStat.isDirectory() ? `${entry}/` : entry);
			} catch (error) {
				entryErrors.push(`${entry}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		const notices: string[] = [];
		const truncNotices: string[] = [];
		if (entryErrors.length > 0) {
			notices.push(`Skipped ${entryErrors.length} unreadable entry(ies): ${entryErrors.join("; ")}`);
		}
		if (lines.length === 0) {
			return notices.length > 0 ? `Directory has no readable entries\n\n[${notices.join(". ")}]` : "Directory is empty";
		}
		if (outputOffset >= lines.length) {
			const msg = `Offset ${outputOffset} is beyond end of directory (${lines.length} entries total).`;
			return notices.length > 0 ? `${msg}\n\n[${notices.join(". ")}]` : msg;
		}
		const { content, truncated, nextOffset } = capOutput(lines, outputOffset);
		if (entryLimitReached) truncNotices.push(`${effectiveLimit} entries limit`);
		if (truncated && nextOffset !== null) truncNotices.push(`${formatSize(MAX_OUTPUT_BYTES)} limit. Use offset=${nextOffset} to continue`);
		const trailers: string[] = [];
		if (truncNotices.length > 0) trailers.push(`[Truncated: ${truncNotices.join(", ")}]`);
		if (notices.length > 0) trailers.push(`[${notices.join(". ")}]`);
		return trailers.length > 0 ? `${content}\n\n${trailers.join("\n")}` : content;
	}),
};
