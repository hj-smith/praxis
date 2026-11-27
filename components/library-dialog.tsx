"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { XIcon } from "lucide-react";
import { useBackdropDismiss } from "@/components/backdrop-dismiss";
import { useT } from "@/lib/i18n";

export function LibraryDialog({ title, onClose, children }: {
	title: string;
	onClose: () => void;
	children: ReactNode;
}) {
	const t = useT();
	const titleId = useId();
	const content = useRef<HTMLDivElement>(null);
	const backdrop = useBackdropDismiss(onClose);
	useEffect(() => {
		const previous = document.activeElement as HTMLElement;
		content.current!.querySelector<HTMLElement>("[data-library-autofocus], button")!.focus();
		return () => { previous.focus(); };
	}, []);
	return createPortal(
		<div
			{...backdrop}
			className="lh-no-drag fixed inset-0 z-[90] flex items-center justify-center bg-black/40 p-3 sm:p-6"
		>
			<div
				ref={content}
				role="dialog"
				aria-modal="true"
				aria-labelledby={titleId}
				className="flex max-h-[85dvh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border bg-card text-foreground shadow-xl"
				onKeyDown={(event) => {
					if (event.key === "Escape") {
						event.preventDefault(); event.stopPropagation(); onClose();
					}
					if (event.key === "Tab") {
						const fields = Array.from(content.current!.querySelectorAll<HTMLElement>(
							'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), a[href]',
						));
						const first = fields[0]!;
						const last = fields[fields.length - 1]!;
						if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
						if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
					}
				}}
			>
				<header className="flex items-center justify-between gap-3 border-b px-5 py-3">
					<h2 id={titleId} className="text-lg font-semibold">{title}</h2>
					<button type="button" onClick={onClose} aria-label={t("recall.library.close")} className="lh-icon-button">
						<XIcon aria-hidden="true" className="size-4" />
					</button>
				</header>
				<div className="overflow-y-auto p-5">{children}</div>
			</div>
		</div>, document.body,
	);
}
