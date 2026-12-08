"use client";

import { Children, cloneElement, isValidElement, useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { XIcon } from "lucide-react";
import { useBackdropDismiss } from "@/components/backdrop-dismiss";
import { useT } from "@/lib/i18n";
import { LibraryChoice } from "@/components/library-choice";
import { LibraryPanel } from "@/components/library-panel";
import type { NamedLibraryRoot } from "@/src/server/library";

export const LIBRARY_ADDED_EVENT = "lh-library-added";
export const LIBRARY_CLOSED_EVENT = "lh-library-closed";

type LibraryResult = { roots: NamedLibraryRoot[]; added: string[]; duplicates: string[]; errors?: Array<{ path: string; error: string }> };

async function saveLibrary<T>(method: "POST" | "PATCH", body: object): Promise<T> {
	const response = await fetch("/api/library", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
	const result = await response.json() as T & { error?: string };
	if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);
	return result;
}

export function LibraryDialog({ title, onClose, children }: {
	title: string;
	onClose: () => void;
	children: ReactNode;
}) {
	const t = useT();
	const titleId = useId();
	const content = useRef<HTMLDivElement>(null);
	const close = () => {
		onClose();
		window.dispatchEvent(new Event(LIBRARY_CLOSED_EVENT));
	};
	const backdrop = useBackdropDismiss(close);
	const [unreadableCount, setUnreadableCount] = useState(0);
	const [organizationError, setOrganizationError] = useState("");
	const [duplicates, setDuplicates] = useState<string[]>([]);
	const [failure, setFailure] = useState("");
	const [adding, setAdding] = useState(false);
	const [updatedNames, setUpdatedNames] = useState<Record<string, string>>({});
	useEffect(() => {
		const controller = new AbortController();
		void fetch("/api/library?organization", { signal: controller.signal }).then(async (response) => {
			const body = await response.json() as { unreadableCount: number; error?: string };
			if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
			setUnreadableCount(body.unreadableCount);
		}).catch((error: Error) => { if (!controller.signal.aborted) setOrganizationError(error.message); });
		return () => controller.abort();
	}, []);

	const body = Children.map(children, (child) => {
		if (isValidElement<ComponentProps<typeof LibraryChoice>>(child) && child.type === LibraryChoice) {
			const { paths, onCancel, busy } = child.props;
			return cloneElement(child, { busy: busy || adding, onAdd: async (extract) => {
				setAdding(true); setFailure(""); setDuplicates([]);
				try {
					const result = await saveLibrary<LibraryResult>("POST", { paths, extract });
					setDuplicates(result.duplicates);
					setFailure((result.errors ?? []).map(({ path, error }) => `${path}：${error}`).join("\n"));
					if (result.added.length) window.dispatchEvent(new CustomEvent(LIBRARY_ADDED_EVENT, { detail: result }));
					onCancel();
				} catch (error) { setFailure((error as Error).message); }
				finally { setAdding(false); }
			} });
		}
		if (isValidElement<ComponentProps<typeof LibraryPanel>>(child) && child.type === LibraryPanel) {
			const roots = child.props.roots as NamedLibraryRoot[];
			return <>{child}{roots.length > 0 && <details className="mt-5 border-t pt-3 text-sm">
				<summary className="cursor-pointer font-medium">{t("recall.library.displayNames")}
					{roots.map((root) => updatedNames[root.id] ?? root.displayName).filter(Boolean).map((name, index) => <span key={index} className="ml-2 text-muted-foreground">{name}</span>)}
				</summary>
				{roots.map((root) => <LibraryName key={root.id} root={root} name={updatedNames[root.id] ?? root.displayName ?? ""}
					onSave={(name) => setUpdatedNames((values) => ({ ...values, [root.id]: name }))} />)}
			</details>}</>;
		}
		return child;
	});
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
						event.preventDefault(); event.stopPropagation(); close();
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
					<button type="button" onClick={close} aria-label={t("recall.library.close")} className="lh-icon-button">
						<XIcon aria-hidden="true" className="size-4" />
					</button>
				</header>
				<div className="overflow-y-auto p-5">
					{unreadableCount > 0 && <p role="status" className="mb-3 text-sm text-muted-foreground">{t("recall.library.unreadable", { n: unreadableCount })}</p>}
					{organizationError && <p role="alert" className="mb-3 text-sm text-destructive">{organizationError}</p>}
					{duplicates.length > 0 && <p role="status" className="mb-3 break-words text-sm">{t("recall.library.duplicate", { paths: duplicates.join("、") })}</p>}
					{failure && <p role="alert" className="mb-3 whitespace-pre-wrap break-words text-sm text-destructive">{t("recall.library.actionFailed")} {failure}</p>}
					{body}
				</div>
			</div>
		</div>, document.body,
	);
}

function LibraryName({ root, name, onSave }: { root: NamedLibraryRoot; name: string; onSave: (name: string) => void }) {
	const t = useT();
	const input = useRef<HTMLInputElement>(null);
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState("");
	return <form className="mt-3" onSubmit={async (event) => {
		event.preventDefault();
		const displayName = input.current!.value;
		setBusy(true); setFailure("");
		try {
			const result = await saveLibrary<{ roots: NamedLibraryRoot[] }>("PATCH", { id: root.id, displayName });
			onSave(result.roots.find((item) => item.id === root.id)!.displayName!);
		} catch (error) { setFailure((error as Error).message); }
		finally { setBusy(false); }
	}}>
		<label className="block break-all">
			<span className="font-medium">{name || root.path}</span>
			{name && <span className="ml-2 text-xs text-muted-foreground">{root.path}</span>}
			<input ref={input} key={name} className="lh-field mt-1 block w-full" name="displayName" aria-label={t("recall.library.displayName", { path: root.path })} defaultValue={name} />
		</label>
		<button type="submit" disabled={busy} className="lh-button mt-2">{t("recall.library.saveName")}</button>
		{failure && <p role="alert" className="mt-1 text-destructive">{failure}</p>}
	</form>;
}
