"use client";

import { useCallback, useEffect, useState } from "react";
import { XIcon } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { claimClipboardImages, ClipboardImageDraft, type ClipboardImageMessages } from "./clipboard-images";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";
import type { CaptureClipboardSubmission } from "./plugin-submission-adapters";
import { useSessionMermaid } from "./session-overlay";

const labels = {
	en: {
		format: "Paste a PNG, JPEG, WebP, or GIF image.",
		size: "Each pasted image must be 25 MiB or smaller.",
		count: "You can attach up to 10 images per message.",
		total: "Total pasted images exceed the 25 MiB request limit.",
		heading: "Images to send",
		pasted: (index: number) => `pasted image ${index}`,
		preview: (name: string) => `Preview ${name}`,
		remove: (name: string) => `Remove ${name}`,
	},
	"zh-CN": {
		format: "请粘贴 PNG、JPEG、WebP 或 GIF 图片。",
		size: "每张图片最多 25 MiB。",
		count: "每条消息最多附上 10 张图片。",
		total: "已粘贴图片总大小超过 25 MiB 限制。",
		heading: "待发送的图片",
		pasted: (index: number) => `粘贴的图片 ${index}`,
		preview: (name: string) => `预览 ${name}`,
		remove: (name: string) => `移除 ${name}`,
	},
};

export interface LearnerImageClipboard {
	images: ClipboardImageDraft["images"];
	notice: string;
	capture: CaptureClipboardSubmission;
	remove: (id: number) => void;
	onPasteImages: (event: ClipboardEvent) => void;
}

/** Native field owners choose the draft lifetime; the hook only binds the
 * eligible editor, rendering and acknowledgment to that draft. */
export function useLearnerImageClipboard(
	enabled: boolean,
	owner?: ClipboardImageDraft,
	onRemove?: () => void,
): LearnerImageClipboard {
	const controller = useOptionalInteractionLayers();
	const copy = labels[useI18n().locale];
	const [local] = useState(() => new ClipboardImageDraft());
	const draft = owner ?? local;
	const [, setVersion] = useState(0);
	const refresh = useCallback(() => setVersion((v) => v + 1), []);
	useEffect(() => {
		if (owner) return;
		return () => local.clear();
	}, [owner, local]);

	const messages: ClipboardImageMessages = {
		format: copy.format,
		size: copy.size,
		count: copy.count,
		total: copy.total,
	};

	return {
		images: draft.images,
		notice: draft.notice,
		capture: () => draft.capture(refresh),
		remove: (id: number) => {
			draft.remove(new Set([id]));
			onRemove?.();
			refresh();
		},
		onPasteImages(event: ClipboardEvent) {
			if (enabled && isInteractionScopeEligible(event.currentTarget as HTMLElement, controller)) {
				claimClipboardImages(event, (files) => {
					draft.add(files, messages);
					refresh();
				});
			}
		},
	};
}

export function LearnerImageStrip({ clipboard }: { clipboard: LearnerImageClipboard }) {
	const preview = useSessionMermaid()?.openImage;
	const copy = labels[useI18n().locale];
	return (
		<>
			{clipboard.images.length > 0 && (
				<ul aria-label={copy.heading} data-testid="pending-images" className="flex min-w-0 gap-2 overflow-x-auto px-2 pt-2">
					{clipboard.images.map(({ id, file, url }, index) => {
						const label = file.name || copy.pasted(index + 1);
						// eslint-disable-next-line @next/next/no-img-element -- An unsent local object URL is only available in this browser.
						const thumbnail = <img src={url} alt={label} className="size-full object-contain" draggable={false} />;
						return (
							<li key={id} className="relative h-16 w-20 shrink-0 overflow-hidden rounded-lg border bg-background">
								{preview ? (
									<button
										type="button"
										className="block size-full cursor-zoom-in"
										aria-label={copy.preview(label)}
										onClick={(event) => {
											const image = event.currentTarget.querySelector("img");
											if (image?.naturalWidth && image.naturalHeight) {
												preview({ src: url, width: image.naturalWidth, height: image.naturalHeight });
											}
										}}
									>
										{thumbnail}
									</button>
								) : thumbnail}
								<button
									type="button"
									aria-label={copy.remove(label)}
									onClick={() => clipboard.remove(id)}
									className="absolute top-0.5 right-0.5 grid size-6 place-items-center rounded-md border bg-card hover:bg-accent"
								>
									<XIcon className="size-3.5" aria-hidden="true" />
								</button>
							</li>
						);
					})}
				</ul>
			)}
			{clipboard.notice && <p role="status" className="px-2 pt-1 text-xs text-muted-foreground">{clipboard.notice}</p>}
		</>
	);
}
