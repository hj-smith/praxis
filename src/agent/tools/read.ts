import * as fs from "node:fs/promises";
import { Type } from "typebox";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute, type ImageFileResult } from "../tool-execute.ts";
import { resolveSourcePath } from "./fs-shared.ts";
import { detectSupportedImageMimeTypeFromFile, processImage } from "../image-processing/index.ts";

/**
 * The read tool — sources v0 (2026-09): a Node port of pi's read semantics
 * for the learner's local files. The flow is learner-owned: he pastes file
 * paths into the chat, the agent reads on its own terms (nothing is
 * auto-injected). Broad local reads remain the scope, except the shared
 * sensitive-location/credential denials and optional folder boundary in fs-shared.ts; this is not a sandbox.
 *
 * Ported behaviors (mirroring pi's dist/core/tools/read.js):
 * - text files: utf-8, offset (1-indexed) / limit slicing, and the
 *   2000-line / 50KB truncation ceiling with actionable "use offset=N"
 *   continuation notices — a huge file never silently floods the context.
 * - image files (jpg/png/gif/webp/bmp): returned as native image content
 *   parts so the vision-capable model actually SEES them (teacher's
 *   glm-5.3-flash accepts image input per pi's zai catalog; tool-execute's
 *   toToolResult maps ImageFileResult to pi's ImageContent).
 * - unreadable/missing files throw — pi turns that into an error tool
 *   result the model sees and recovers from.
 *
 * Usage guidance ships in the description (the self-contained-tools
 * principle, user-decided 2026-09: system prompts reference only
 * always-on tools — read IS always-on, but its doctrine still lives here).
 */

const MAX_LINES = 4000;
const MAX_BYTES = 200 * 1024;

const readInput = Type.Object({
	path: Type.String({ minLength: 1, description: "Path to the file to read (relative or absolute)" }),
	offset: Type.Optional(Type.Integer({ minimum: 1, description: "Line number to start reading from (1-indexed)" })),
	limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of lines to read" })),
	charOffset: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset within the starting line (0-indexed) for continuing a single long line" })),
});

function formatSize(bytes: number): string {
	return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${bytes}B`;
}

/** Slice a single long line by UTF-8 byte budget without splitting surrogate pairs. */
function sliceLineByBytes(line: string, startChar: number, maxBytes: number): { chunk: string; endChar: number } {
	let end = startChar;
	let bytes = 0;
	while (end < line.length) {
		const cp = line.codePointAt(end)!;
		const charLen = cp > 0xffff ? 2 : 1;
		const charBytes = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
		if (bytes + charBytes > maxBytes && end > startChar) break;
		bytes += charBytes;
		end += charLen;
	}
	return { chunk: line.slice(startChar, end), endChar: end };
}

/** Slice + paginate the text body; single lines exceeding MAX_BYTES paginate by character instead of returning 0 lines. */
function readTextSlice(text: string, offset: number | undefined, limit: number | undefined, charOffset: number | undefined): string {
	const allLines = text.split("\n");
	const totalLines = allLines.length;
	const startLine = offset ? Math.max(0, offset - 1) : 0;
	if (startLine >= totalLines) {
		throw new Error(`Offset ${offset} is beyond end of file (${totalLines} lines total)`);
	}
	const firstLine = allLines[startLine]!;
	if (charOffset !== undefined || Buffer.byteLength(firstLine, "utf-8") > MAX_BYTES) {
		const startChar = charOffset ?? 0;
		if (startChar > firstLine.length || (startChar === firstLine.length && firstLine.length > 0)) {
			throw new Error(`charOffset ${startChar} is beyond end of line ${startLine + 1} (${firstLine.length} chars total)`);
		}
		const { chunk, endChar } = sliceLineByBytes(firstLine, startChar, MAX_BYTES);
		if (endChar < firstLine.length) {
			return `${chunk}\n\n[Showing line ${startLine + 1} chars ${startChar}-${endChar} of ${firstLine.length} (${formatSize(MAX_BYTES)} limit). Use offset=${startLine + 1}, charOffset=${endChar} to continue this line.]`;
		}
		const remaining = totalLines - (startLine + 1);
		if (remaining > 0) {
			return `${chunk}\n\n[Finished line ${startLine + 1} (chars ${startChar}-${endChar} of ${firstLine.length}). ${remaining} more lines in file. Use offset=${startLine + 2} to continue.]`;
		}
		return chunk;
	}
	// honor an explicit limit first (never beyond EOF)
	let selected = allLines.slice(startLine, limit !== undefined ? startLine + limit : totalLines);
	// then the default line ceiling when limit was not explicitly supplied
	let truncatedBy: "lines" | "bytes" | null = null;
	if (limit === undefined && selected.length > MAX_LINES) {
		selected = selected.slice(0, MAX_LINES);
		truncatedBy = "lines";
	}
	// then the byte ceiling (always keep at least 1 line so pagination progresses)
	let bytes = 0;
	const fitted: string[] = [];
	for (const line of selected) {
		const nextBytes = bytes + Buffer.byteLength(line, "utf-8") + (fitted.length > 0 ? 1 : 0);
		if (nextBytes > MAX_BYTES && fitted.length > 0) {
			truncatedBy = "bytes";
			break;
		}
		fitted.push(line);
		bytes = nextBytes;
	}
	selected = fitted;
	if (truncatedBy === null) {
		const remaining = totalLines - (startLine + selected.length);
		if (remaining > 0) {
			return `${selected.join("\n")}\n\n[${remaining} more lines in file. Use offset=${startLine + selected.length + 1} to continue.]`;
		}
		return selected.join("\n");
	}
	const endLineDisplay = startLine + selected.length;
	const reason =
		truncatedBy === "lines" ? `${MAX_LINES} line limit` : `${formatSize(MAX_BYTES)} limit`;
	return `${selected.join("\n")}\n\n[Showing lines ${startLine + 1}-${endLineDisplay} of ${totalLines} (${reason}). Use offset=${endLineDisplay + 1} to continue.]`;
}

/**
 * The read tool, shared verbatim by the prober and the teacher. Sources v1
 * (2026-09-19): the description is pi-verbatim (user: copy tool usage
 * guidance exactly) — the teaching doctrine moved to the shared prompt
 * fragment (prompts/shared/). Relative paths resolve against the
 * learner's home (fs-shared.ts), the harness's anchor.
 */
export type ReadModel = Pick<Model<Api>, "input" | "inputLimits">;

/** One implementation for every learner-file reader. Bind the active model
 * per agent, rather than sharing mutable model state between conversations.
 * Home-relative paths, text slicing and the app's abort guard stay unchanged;
 * image detection/processing and its notes follow native Pi read behavior. */
export function createReadTool(model?: ReadModel): AgentTool<typeof readInput> {
	return {
		name: "read",
		label: "read",
		description: `Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. For text files, output paginates at ${MAX_LINES} lines or ${formatSize(MAX_BYTES)} (whichever is hit first); use offset/limit for multi-line files and charOffset to continue a single long line. File access settings and protected-location denials apply; use ls without a path to discover allowed folders when restricted.`,
		parameters: readInput,
		execute: serverExecute("read", readInput, async ({ path: rawPath, offset, limit, charOffset }, { signal }): Promise<string | ImageFileResult> => {
			const absolute = resolveSourcePath(rawPath);
			const mime = await detectSupportedImageMimeTypeFromFile(absolute);
			const buffer = await fs.readFile(absolute, { signal });
			if (mime) {
				const processed = await processImage(buffer, mime, { resizeOptions: model?.inputLimits?.images?.resize });
				signal?.throwIfAborted();
				const note = processed.ok
					? [`Read image file [${processed.mimeType}]`, ...processed.hints]
					: [`Read image file [${mime}]`, processed.message];
				if (model && !model.input.includes("image")) {
					note.push("[Current model does not support images. The image will be omitted from this request.]");
				}
				return {
					text: note.join("\n"),
					...(processed.ok ? { images: [{ data: processed.data, mimeType: processed.mimeType }] } : {}),
				};
			}
			return readTextSlice(buffer.toString("utf-8"), offset, limit, charOffset);
		}),
	};
}

export const readTool = createReadTool();
