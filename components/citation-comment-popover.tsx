"use client";
import { useT } from "@/lib/i18n";


import { useEffect, useRef, useState } from "react";
import { serializeCitation, withCitationComment } from "@/src/core";
import { MenuShell } from "./menu-shell";
import { useInteractionLayers, type CloseOutcome } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";
import { CitationCommentEditor, commentDismissalOutcome, type CommentDismissal } from "./citation-comment-editor";
import type { CitationEditTarget } from "./citation-actions";
import { highlightRange } from "./citation-source";
import { PATH_SOURCE_ATTRIBUTE } from "./path-input-dom";
import { UPDATE_CITATION_EVENT, type UpdateCitationDetail } from "./path-input";
import { resolveCitationRange } from "./selection-text";

/** The comment popover for one composer citation: anchored to the cited
 *  tutor text (highlighted while open), else to the chip. */
export function CitationCommentPopover({ target, transcript, composer, onClose, onSend }: {
	target: CitationEditTarget;
	transcript: HTMLElement | null;
	composer: () => HTMLElement | null;
	onClose: () => void;
	/** Save-and-send: the composer's own send, run after the link updates. */
	onSend: () => void;
}) {
	const t = useT();
	const rootRef = useRef<HTMLDivElement>(null);
	const anchorRef = useRef<HTMLElement | null>(null);
	const controller = useInteractionLayers();
	const draftRef = useRef<string | null>(null);
	const [saveError, setSaveError] = useState<string>();
	const { citation } = target;

	const sourceRange = () => (transcript ? resolveCitationRange(transcript, citation.messageId, citation) : null);
	const chipHost = () => target.host?.isConnected ? target.host
		: Array.from(composer()?.querySelectorAll<HTMLElement>(`[${PATH_SOURCE_ATTRIBUTE}]`) ?? []).find((host) => host.getAttribute(PATH_SOURCE_ATTRIBUTE) === target.link) ?? null;
	anchorRef.current = chipHost() ?? composer();

	const update = (source: string | null): NonNullable<UpdateCitationDetail["result"]> => {
		const root = target.input ?? composer();
		if (!root?.isConnected) return "citation-missing";
		const detail: UpdateCitationDetail = {
			start: target.start,
			end: target.start + target.link.length,
			previous: target.link,
			source,
			...(source === null && target.fresh ? { spaceBefore: target.fresh.spaceBefore, spaceAfter: target.fresh.spaceAfter } : {}),
		};
		const View = root.ownerDocument.defaultView;
		root.dispatchEvent(new (View?.CustomEvent ?? CustomEvent)(UPDATE_CITATION_EVENT, { detail }));
		return detail.result ?? "citation-missing";
	};
	const save = (comment: string, andSend: boolean): CloseOutcome => {
		try {
			const next = serializeCitation(withCitationComment(citation, comment));
			if (next !== target.link) {
				const result = update(next);
				if (result !== "updated") {
					setSaveError(t(result === "composing" ? "upstream.citationStillComposing" : "upstream.citationMissingFromInput"));
					return "handled-without-close";
				}
			}
		} catch (error) {
			setSaveError(error instanceof Error ? error.message : String(error));
			return "handled-without-close";
		}
		onClose();
		if (andSend) onSend();
		return "closed";
	};
	const cancel = () => {
		if (target.fresh) update(null); // a just-cited chip leaves with its spaces
		onClose();
	};
	const dismiss = (reason: CommentDismissal): CloseOutcome => {
		const outcome = commentDismissalOutcome({ reason, draft: draftRef.current, saved: citation.comment });
		if (outcome === "commit") return save(draftRef.current!, false);
		if (reason === "escape") cancel();
		else onClose();
		return "closed";
	};
	const dismissRef = useRef(dismiss);
	dismissRef.current = dismiss;

	// The cited words stay highlighted while the comment is being written.
	useEffect(() => {
		const range = sourceRange();
		return range ? highlightRange("lh-citation-comment", range) : undefined;
	}, [transcript, target]);

	useEffect(() => {
		const inside = (node: EventTarget | null) => node instanceof Node && !!rootRef.current?.contains(node);
		const eligible = () => isInteractionScopeEligible(rootRef.current, controller);
		const onPointerDown = (event: PointerEvent) => { if (eligible() && !inside(event.target)) dismissRef.current("outside"); };
		const onFocusOut = (event: FocusEvent) => { if (eligible() && event.relatedTarget && !inside(event.relatedTarget)) dismissRef.current("focus-out"); };
		const root = rootRef.current;
		document.addEventListener("pointerdown", onPointerDown);
		root?.addEventListener("focusout", onFocusOut);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			root?.removeEventListener("focusout", onFocusOut);
		};
	}, [controller]);

	const getAnchorRect = () => {
		const lines = sourceRange()?.getClientRects();
		const last = lines && lines.length > 0 ? lines[lines.length - 1]! : null;
		return last ?? chipHost()?.getBoundingClientRect() ?? null;
	};

	return (
		<MenuShell testid="citation-comment-popover" anchorRef={anchorRef} getAnchorRect={getAnchorRect} preferredSide="down" align="right" menuClass="w-80 rounded-xl border bg-popover p-2 text-sm shadow-xl"
			onClose={(reason) => dismissRef.current(reason === "escape" ? "escape" : "outside")}>
			<div ref={rootRef} role="dialog" aria-label={t("upstream.citationEdit")}>
				<CitationCommentEditor
					initial={citation.comment}
					onDraftChange={(draft) => { draftRef.current = draft; }}
					onSave={save}
					onCancel={cancel}
				/>
				{saveError && <p role="alert" className="mt-2 text-xs text-destructive">{saveError}</p>}
			</div>
		</MenuShell>
	);
}
