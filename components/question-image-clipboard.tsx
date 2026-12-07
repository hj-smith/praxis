"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { XIcon } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { eventBinding, isSubmissionImageMimeType } from "@/src/core";
import { claimClipboardImages } from "./clipboard-images";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";
import type { CaptureClipboardSubmission } from "./plugin-submission-adapters";
import { useSessionMermaid } from "./session-overlay";

const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
type NotebookImage = { id: number; file: File; url: string };

const labels = {
	en: {
		format: "Paste a PNG, JPEG, WebP, or GIF image.",
		size: "Each pasted image must be 25 MiB or smaller.",
		count: "You can attach up to 10 images per answer.",
		heading: "Images to send",
		pasted: (index: number) => `pasted image ${index}`,
		preview: (name: string) => `Preview ${name}`,
		remove: (name: string) => `Remove ${name}`,
	},
	"zh-CN": {
		format: "??? PNG?JPEG?WebP ? GIF ???",
		size: "?????? 25 MiB?",
		count: "?????? 10 ????",
		heading: "??????",
		pasted: (index: number) => `????? ${index}`,
		preview: (name: string) => `?? ${name}`,
		remove: (name: string) => `?? ${name}`,
	},
};

export function useQuestionImageClipboard(enabled: boolean, occurrence: string) {
	const controller = useOptionalInteractionLayers();
	const copy = labels[useI18n().locale];
	const [images, setImages] = useState<NotebookImage[]>([]);
	const [notice, setNotice] = useState("");
	const current = useRef<NotebookImage[]>([]);
	const owner = useRef(occurrence);
	const nextId = useRef(0);
	const remove = useCallback((ids: ReadonlySet<number>) => {
		current.current = current.current.filter(image => {
			if (!ids.has(image.id)) return true;
			URL.revokeObjectURL(image.url);
			return false;
		});
		setImages(current.current);
		setNotice("");
	}, []);
	useLayoutEffect(() => {
		if (owner.current === occurrence) return;
		owner.current = occurrence;
		remove(new Set(current.current.map(image => image.id)));
	}, [occurrence, remove]);
	useEffect(() => () => {
		for (const image of current.current) URL.revokeObjectURL(image.url);
		current.current = [];
	}, []);
	function add(files: File[]) {
		const next = [...current.current];
		const notices = new Set<string>();
		for (const file of files) {
			if (!file.size || !isSubmissionImageMimeType(file.type)) notices.add(copy.format);
			else if (file.size > MAX_IMAGE_BYTES) notices.add(copy.size);
			else if (next.length >= MAX_IMAGES) notices.add(copy.count);
			else next.push({ id: ++nextId.current, file, url: URL.createObjectURL(file) });
		}
		current.current = next;
		setImages(next);
		setNotice([...notices].join(" "));
	}
	const capture: CaptureClipboardSubmission = () => {
		const captured = current.current;
		return { files: captured.map(image => image.file), accepted: () => remove(new Set(captured.map(image => image.id))) };
	};
	return {
		images: owner.current === occurrence ? images : [], notice, capture,
		remove: (id: number) => remove(new Set([id])),
		scope: {
			onPasteCapture(event: ClipboardEvent<HTMLElement>) {
				if (enabled && isInteractionScopeEligible(event.currentTarget, controller)) claimClipboardImages(event.nativeEvent, add);
			},
			onKeyDown(event: KeyboardEvent<HTMLElement>) {
				const binding = eventBinding(event.nativeEvent);
				if (enabled && (binding === "mod+c" || binding === "mod+v") && isInteractionScopeEligible(event.currentTarget, controller)) event.stopPropagation();
			},
		},
	};
}

export function QuestionImageStrip({ clipboard }: { clipboard: ReturnType<typeof useQuestionImageClipboard> }) {
	const preview = useSessionMermaid()?.openImage;
	const copy = labels[useI18n().locale];
	return <>
		{clipboard.images.length > 0 && <ul aria-label={copy.heading} data-testid="pending-images" className="flex min-w-0 gap-2 overflow-x-auto px-2 pt-2">
			{clipboard.images.map(({ id, file, url }, index) => {
				const label = file.name || copy.pasted(index + 1);
				// eslint-disable-next-line @next/next/no-img-element -- An unsent local object URL is only available in this browser.
				const thumbnail = <img src={url} alt={label} className="size-full object-contain" draggable={false} />;
				return <li key={id} className="relative h-16 w-20 shrink-0 overflow-hidden rounded-lg border bg-background">
					{preview ? <button type="button" className="block size-full cursor-zoom-in" aria-label={copy.preview(label)} onClick={event => {
						const image = event.currentTarget.querySelector("img");
						if (image?.naturalWidth && image.naturalHeight) preview({ src: url, width: image.naturalWidth, height: image.naturalHeight });
					}}>{thumbnail}</button> : thumbnail}
					<button type="button" aria-label={copy.remove(label)} onClick={() => clipboard.remove(id)}
						className="absolute top-0.5 right-0.5 grid size-6 place-items-center rounded-md border bg-card hover:bg-accent">
						<XIcon className="size-3.5" aria-hidden="true" />
					</button>
				</li>;
			})}
		</ul>}
		{clipboard.notice && <p role="status" className="px-2 pt-1 text-xs text-muted-foreground">{clipboard.notice}</p>}
	</>;
}
