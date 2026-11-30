import { readUploadFormData } from "../../lib/bounded-form-data.ts";
import { convertPdf } from "../agent/subagents/pdf-ops.ts";
import { joinPages } from "../agent/subagents/pdf-markdown.ts";
import { PluginHostError } from "./plugin-host.ts";

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d];
const CONTROL = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g;

/** Pure upload conversion. Each PDF has its own loading task and teardown. */
export function createPluginDocumentConverter(deps: { convertPdf?: typeof convertPdf } = {}) {
	const pdfConverter = deps.convertPdf ?? convertPdf;
	return {
		async convert(request: Request, signal: AbortSignal): Promise<{ name: string; markdown: string; notices: string[] }> {
			let form: FormData;
			try {
				form = await readUploadFormData(request, signal);
			} catch (error) {
				signal.throwIfAborted();
				throw new PluginHostError(400, `Could not read the upload: ${error instanceof Error ? error.message : String(error)}`);
			}
			const entries = [...form.entries()];
			const entry = entries[0];
			if (entries.length !== 1 || !entry || entry[0] !== "file" || !(entry[1] instanceof File)) {
				throw new PluginHostError(400, "Upload exactly one file in the file field.");
			}
			const file = entry[1];
			const bytes = new Uint8Array(await file.arrayBuffer());
			signal.throwIfAborted();
			let markdown: string;
			const notices: string[] = [];
			if (PDF_MAGIC.every((byte, i) => bytes[i] === byte) || /\.pdf$/i.test(file.name)) {
				let pdf;
				try { pdf = await pdfConverter(bytes, Infinity, { signal }); }
				catch (error) {
					signal.throwIfAborted();
					throw new PluginHostError(400, `Could not open this PDF: ${error instanceof Error ? error.message : String(error)}`);
				}
				signal.throwIfAborted();
				if (pdf.kind === "unreadable") throw new PluginHostError(400, "Could not open this PDF.");
				if (pdf.kind === "too-long") throw new PluginHostError(400, `Could not convert PDF (${pdf.pageCount} pages).`);
				const skipped = pdf.pages.filter((page) => page.kind === "image-only").length;
				if (!pdf.pages.some((page) => page.kind === "text" && page.markdown.trim())) {
					throw new PluginHostError(400, skipped ? "OCR is not supported. This PDF has no extractable text." : "This PDF is blank or contains no extractable text.");
				}
				markdown = joinPages(pdf.pages);
				notices.push("PDF text extraction may contain errors; check the result against the original.");
				if (skipped) notices.push(`Skipped ${skipped} image-only ${skipped === 1 ? "page" : "pages"}; OCR is not supported.`);
			} else {
				try { markdown = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
				catch { throw new PluginHostError(400, "This document is not valid UTF-8 text."); }
				if (!markdown.trim()) throw new PluginHostError(400, "This document contains no text.");
			}
			return { name: file.name, markdown: markdown.toWellFormed().replace(CONTROL, "\ufffd"), notices };
		},
	};
}
