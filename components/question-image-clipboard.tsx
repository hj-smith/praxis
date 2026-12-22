"use client";

import { useCallback, useEffect, useLayoutEffect, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { useI18n } from "@/lib/i18n";
import { eventBinding } from "@/src/core";
import { claimClipboardImages, ClipboardImageDraft, type ClipboardImageMessages } from "./clipboard-images";
import { ClipboardImageStrip } from "./learner-image-clipboard";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";
import type { CaptureClipboardSubmission } from "./plugin-submission-adapters";

const labels = {
	en: { format: "Paste a PNG, JPEG, WebP, or GIF image." },
	"zh-CN": { format: "请粘贴 PNG、JPEG、WebP 或 GIF 图片。" },
};

export function useQuestionImageClipboard(enabled: boolean, occurrence: string) {
	const controller = useOptionalInteractionLayers();
	const copy = labels[useI18n().locale];
	const [draft] = useState(() => new ClipboardImageDraft());
	const [, setVersion] = useState(0);
	const refresh = useCallback(() => setVersion((value) => value + 1), []);
	const [owner] = useState(() => ({ occurrence }));
	useLayoutEffect(() => {
		if (owner.occurrence === occurrence) return;
		owner.occurrence = occurrence;
		draft.clear();
		refresh();
	}, [draft, occurrence, owner, refresh]);
	useEffect(() => () => draft.clear(), [draft]);

	const messages: ClipboardImageMessages = { format: copy.format };
	const add = (files: File[]) => {
		draft.add(files, messages);
		refresh();
	};
	const remove = (id: number) => {
		draft.remove(new Set([id]));
		refresh();
	};
	const capture: CaptureClipboardSubmission = () => draft.capture(refresh);
	return {
		images: owner.occurrence === occurrence ? draft.images : [],
		notice: draft.notice,
		capture,
		remove,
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
	return <ClipboardImageStrip clipboard={clipboard} />;
}
