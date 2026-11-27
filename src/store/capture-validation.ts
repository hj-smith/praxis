import path from "node:path";
import { createHash } from "node:crypto";
import { MAX_ATTACHMENT_BYTES, type CaptureInput, type AttachmentMetadata } from "../core/capture.ts";

export class CaptureError extends Error {
	constructor(message: string, readonly status = 400, readonly code = "invalid_capture") { super(message); }
}
export const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const extensions: Record<string, readonly string[]> = {
	"image/jpeg": [".jpg", ".jpeg"], "image/png": [".png"], "image/heic": [".heic"],
	"image/webp": [".webp"], "application/pdf": [".pdf"],
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"],
	"text/plain": [".txt"], "text/markdown": [".md", ".markdown"],
};
export function validateAttachment(input: NonNullable<CaptureInput["attachment"]>): { bytes: Buffer; metadata: AttachmentMetadata } {
	const { filename: original_filename, mime, base64 } = input;
	const filename = original_filename.split(/[\\/]/).at(-1)!.replace(/[<>:"|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, "");
	if (!filename || !extensions[mime]?.includes(path.extname(filename).toLowerCase())) throw new CaptureError("Unsupported attachment MIME or extension", 415);
	if (!base64 || base64.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(base64) || !/^[^=]*={0,2}$/.test(base64)) throw new CaptureError("Invalid base64 attachment");
	const bytes = Buffer.from(base64, "base64");
	if (bytes.toString("base64") !== base64) throw new CaptureError("Invalid base64 attachment");
	if (bytes.length > MAX_ATTACHMENT_BYTES) throw new CaptureError("Attachment exceeds 10 MiB", 413);
	const starts = (...signature: number[]) => bytes.subarray(0, signature.length).equals(Buffer.from(signature));
	const ascii = (start: number, end: number) => bytes.toString("ascii", start, end);
	const binary = mime === "application/pdf" ? ascii(0, 4) === "%PDF"
		: mime.endsWith("wordprocessingml.document") ? starts(0x50, 0x4b, 3, 4)
		: mime === "image/png" ? starts(137, 80, 78, 71, 13, 10, 26, 10)
		: mime === "image/jpeg" ? starts(255, 216, 255)
		: mime === "image/webp" ? ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP"
		: mime === "image/heic" ? ascii(4, 8) === "ftyp" && ["heic", "heix", "mif1"].includes(ascii(8, 12))
		: false;
	if (mime.startsWith("text/")) {
		try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { throw new CaptureError("Text attachment is not UTF-8", 415, "mime_mismatch"); }
		const binarySignature = starts(0x50, 0x4b, 3, 4) || ascii(0, 4) === "%PDF"
			|| starts(137, 80, 78, 71, 13, 10, 26, 10) || starts(255, 216, 255)
			|| (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP")
			|| (ascii(4, 8) === "ftyp" && ["heic", "heix", "mif1"].includes(ascii(8, 12)));
		if (bytes.includes(0) || binarySignature) throw new CaptureError("Text attachment contains binary content", 415, "mime_mismatch");
	} else if (!binary) throw new CaptureError("Attachment signature does not match MIME", 415, "mime_mismatch");
	return { bytes, metadata: { original_filename, filename, mime, size: bytes.length, sha256: sha(bytes) } };
}
