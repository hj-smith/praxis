import { createHash } from "node:crypto";
import type { CaptureInput, AttachmentMetadata } from "../core/capture.ts";

export class CaptureError extends Error {
	constructor(message: string, readonly status = 400, readonly code = "invalid_capture") { super(message); }
}
export const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

export function decodeAttachment(input: NonNullable<CaptureInput["attachment"]>): { bytes: Buffer; metadata: AttachmentMetadata } {
	const { filename: original_filename, mime, base64 } = input;
	const filename = original_filename.split(/[\\/]/).at(-1)!.replace(/[<>:"|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, "");
	const bytes = Buffer.from(base64, "base64");
	return { bytes, metadata: { original_filename, filename, mime, size: bytes.length, sha256: sha(bytes) } };
}
