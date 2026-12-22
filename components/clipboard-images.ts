import { isSubmissionImageMimeType } from "../src/core/index.ts";
import type { CaptureClipboardSubmission } from "./plugin-submission-adapters.ts";

export type ClipboardImageItem = { id: number; file: File; url: string };

/** Clipboard files and items can expose the same native file through separate
 * JS wrappers. Keep one copy across the two lists and preserve repeats within
 * a list when the learner actually copied the same image more than once. */
export function claimClipboardImages(event: ClipboardEvent, receive?: (files: File[]) => void): boolean {
	const transfer = event.clipboardData;
	if (!receive || event.defaultPrevented || !transfer) return false;
	const files = Array.from(transfer.files ?? []).filter(file => file.type.startsWith("image/"));
	const key = (file: File) => JSON.stringify([file.name, file.size, file.type]);
	const remainingMatches = new Map<string, number>();
	for (const file of files) {
		const signature = key(file);
		remainingMatches.set(signature, (remainingMatches.get(signature) ?? 0) + 1);
	}
	for (const item of Array.from(transfer.items ?? [])) {
		if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
		let file = item.getAsFile();
		if (!file) continue;
		if (!file.type) file = new File([file], file.name, { type: item.type, lastModified: file.lastModified });
		const signature = key(file);
		const matches = remainingMatches.get(signature) ?? 0;
		if (matches) remainingMatches.set(signature, matches - 1);
		else files.push(file);
	}
	if (!files.length) return false;
	event.preventDefault();
	receive(files);
	return true;
}

const defaultMessages = {
	format: "Paste a PNG, JPEG, WebP, or GIF image.",
};

export type ClipboardImageMessages = typeof defaultMessages;

export class ClipboardImageDraft {
	images: ClipboardImageItem[] = [];
	notice = "";
	private nextId = 0;

	add(files: readonly File[], messages: ClipboardImageMessages = defaultMessages): void {
		const next = [...this.images];
		const notices = new Set<string>();
		for (const file of files) {
			if (!file.size || !isSubmissionImageMimeType(file.type)) {
				notices.add(messages.format);
			} else {
				const url = typeof URL !== "undefined" && typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : "";
				next.push({ id: ++this.nextId, file, url });
			}
		}
		this.images = next;
		this.notice = [...notices].join(" ");
	}

	remove(ids: ReadonlySet<number>): void {
		this.images = this.images.filter((image) => {
			if (!ids.has(image.id)) return true;
			if (image.url && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
				URL.revokeObjectURL(image.url);
			}
			return false;
		});
		this.notice = "";
	}

	clear(): void {
		this.remove(new Set(this.images.map((image) => image.id)));
	}

	capture(onChange?: () => void): ReturnType<CaptureClipboardSubmission> {
		const captured = this.images;
		return {
			files: captured.map((image) => image.file),
			accepted: () => {
				this.remove(new Set(captured.map((image) => image.id)));
				onChange?.();
			},
		};
	}
}
