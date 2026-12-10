/**
 * POST /api/graph/import — the format-agnostic front door's transport
 * (vision §1, 2026-09-13): raw personal-notes files in, one extraction run
 * per file through the SAME pipeline the sessions use. Multipart form data
 * (field "files"); the pipeline resolves the content's source and runs
 * extractor → auditor → merger over uncovered text.
 *
 * The extension selects an available parser. PDF headers also recognize
 * renamed PDFs. Text notes accept UTF-8 and BOM-marked UTF-16.
 * Format and path failures are returned alongside other files' results.
 *
 * Small concurrency cap: the model calls are the slow part, and a burst of
 * 25 simultaneous runs would trip provider rate limits — a 3-wide worker
 * pool keeps the run registry (the dock's status chips) and the ledgers
 * healthy. The dock's chips + graph refetch track progress live through
 * /api/graph/status, as with session runs.
 */
import { createHash } from "node:crypto";
import { convertPdf, extraction, joinPages, NotesImportError, sourceDirectory } from "@/src/server";
import { notesFileFormat, validNotesPath } from "@/lib/notes-import-limits.ts";
import { extractOfficePages, ocrUploadedPdfPages } from "@/src/server/office-ocr.ts";
import { readUploadFormData } from "@/lib/bounded-form-data.ts";
import {
	emit,
	ModelsNotConfiguredError,
	PROVIDER_KEY_MISSING_CODE,
	ProviderKeyMissingError,
	type EmissionStats,
} from "@/src/core";

export const dynamic = "force-dynamic";

interface ImportResult {
	requestIndex: number;
	outcome: "completed" | "failed" | "partial" | "aborted" | "busy";
	filePath: string;
	ok: boolean;
	stats?: EmissionStats;
	error?: string;
	/** The machine discriminator when ok:false is a config refusal — the
	 * BYOK models refusal (owner, 2026-09-22) or the provider-key refusal
	 * (2026-09-25); the client can open the setup/keys flow off it. */
	code?: "models_not_configured" | (typeof PROVIDER_KEY_MISSING_CODE);
	missing?: string[];
	/** The key-refusal specifics (provider_key_missing only). */
	provider?: string;
	slots?: string[];
	/** Shown beside a completed import (every PDF: scanner text may be wrong). */
	notice?: string;
}

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"

type NotesFile = { kind: "notes"; text: string; notice?: string } | { kind: "refused"; error: string };

/** Convert a supported file to text before registering its source. */
async function readNotesFile(file: File, bytes: Uint8Array<ArrayBuffer>): Promise<NotesFile> {
	const format = notesFileFormat(file.name);
	if (!format) return { kind: "refused", error: "No parser is available for this file type." };
	if (!PDF_MAGIC.every((byte, i) => bytes[i] === byte)) {
		if (format === "office") {
			const extension = file.name.slice(file.name.lastIndexOf("."));
			const pages = extractOfficePages(extension, Buffer.from(bytes.buffer));
			const text = pages.map(({ page, text }) => page === undefined ? text : `--- Page ${page} ---\n\n${text}`).join("\n\n");
			return text ? { kind: "notes", text } : { kind: "refused", error: "This document contains no text." };
		}
		if (bytes[0] === 0xff && bytes[1] === 0xfe) return { kind: "notes", text: new TextDecoder("utf-16le").decode(bytes) };
		if (bytes[0] === 0xfe && bytes[1] === 0xff) return { kind: "notes", text: new TextDecoder("utf-16be").decode(bytes) };
		if (bytes.subarray(0, 8192).includes(0)) return { kind: "refused", error: "This file isn't plain text." };
		return { kind: "notes", text: new TextDecoder().decode(bytes) };
	}
	const pdf = await convertPdf(bytes, Infinity);
	switch (pdf.kind) {
		case "unreadable":
			return { kind: "refused", error: "Could not open this PDF." };
		case "too-long":
			throw new Error(`Could not convert PDF (${pdf.pageCount} pages).`);
		case "converted": {
			const imagePages = pdf.pages.filter((page) => page.kind === "image-only").map((page) => page.number);
			const failures: string[] = [];
			let pages = pdf.pages;
			if (imagePages.length > 0) {
				try {
					const recognized = await ocrUploadedPdfPages(file, imagePages, (message) => failures.push(message));
					pages = pages.map((page) => {
						const markdown = recognized.get(page.number);
						return markdown ? { kind: "text", number: page.number, markdown } : page;
					});
				} catch (error) {
					failures.push(`Image-only pages ${imagePages.join(", ")}: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			const text = joinPages(pages);
			if (!text) return { kind: "refused", error: failures.join("\n") || "This PDF is blank or contains no extractable text." };
			return { kind: "notes", text, notice: ["Scanned pages may have errors.", ...failures].join("\n") };
		}
	}
}

export async function POST(request: Request) {
	let form: FormData;
	try {
		form = await readUploadFormData(request);
	} catch (err) {
		return Response.json({ results: [] as ImportResult[], error: `Could not read the upload: ${err instanceof Error ? err.message : String(err)}` }, { status: 400 });
	}
	const files = form.getAll("files").filter((f): f is File => f instanceof File);
	if (files.length === 0) {
		return Response.json({ results: [] as ImportResult[], error: "no files" }, { status: 400 });
	}

	// Keep each path paired with its file even
	// when another entry is missing or invalid.
	const suppliedPaths = form.getAll("paths");
	const results: ImportResult[] = [];
	const queue = files.map((file, requestIndex) => ({
		file, requestIndex, suppliedPath: suppliedPaths.length > 0 ? suppliedPaths[requestIndex] : file.name,
	}));
	const workers = Array.from({ length: Math.min(3, files.length) }, async () => {
		for (;;) {
			const next = queue.shift();
			if (!next) return;
			const { file, requestIndex, suppliedPath } = next;
			if (typeof suppliedPath !== "string" || !validNotesPath(suppliedPath, file.name)) {
				results.push({ filePath: file.name, requestIndex, outcome: "failed", ok: false, error: "Invalid or mismatched relative path." });
				continue;
			}
			const filePath = suppliedPath;
			try {
				const bytes = new Uint8Array(await file.arrayBuffer());
				const notes = await readNotesFile(file, bytes);
				if (notes.kind === "refused") {
					results.push({ filePath, requestIndex, outcome: "failed", ok: false, error: notes.error });
					continue;
				}
				const stats = await extraction.importNotes({
					filePath, text: notes.text, contentFp: createHash("sha256").update(bytes).digest("hex"),
					registerSource: (id) => sourceDirectory.registerImport(filePath, id),
				});
				results.push({ filePath, requestIndex, outcome: "completed", ok: true, stats, ...(notes.notice ? { notice: notes.notice } : {}) });
			} catch (err) {
				if (err instanceof ModelsNotConfiguredError) {
					results.push({ filePath, ok: false, requestIndex, outcome: "failed", error: err.envelope.error,
						code: "models_not_configured", missing: err.envelope.missing });
				} else if (err instanceof ProviderKeyMissingError) {
					results.push({ filePath, ok: false, requestIndex, outcome: "failed", error: err.envelope.error,
						code: PROVIDER_KEY_MISSING_CODE, provider: err.envelope.provider, slots: err.envelope.slots });
				} else {
					results.push({ filePath, requestIndex, ok: false,
						outcome: err instanceof NotesImportError ? err.outcome : "failed",
						...(err instanceof NotesImportError ? { stats: err.partialStats } : {}),
						error: err instanceof Error ? err.message : String(err) });
				}
			} finally { emit("sources-changed", {}); }
		}
	});
	await Promise.all(workers);
	return Response.json({ results });
}
