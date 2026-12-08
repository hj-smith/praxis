"use client";

import { useCallback, useEffect, useState } from "react";
import type { NamedLibraryRoot } from "@/src/server/library";
import { LibraryChoice } from "@/components/library-choice";
import { LibraryDialog, LIBRARY_ADDED_EVENT } from "@/components/library-dialog";
import { LibraryPanel } from "@/components/library-panel";
import { LIBRARY_DROP_EVENT, LIBRARY_OPEN_EVENT } from "@/components/library-events";
import { useT } from "@/lib/i18n";

export function LibraryHost() {
	const t = useT();
	const [open, setOpen] = useState(false);
	const [paths, setPaths] = useState<string[] | null>(null);
	const [roots, setRoots] = useState<NamedLibraryRoot[]>([]);
	const [trash, setTrash] = useState<NamedLibraryRoot[]>([]);
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const refresh = useCallback(async () => {
		try {
			const response = await fetch("/api/library", { cache: "no-store" });
			const body = await response.json() as { roots: NamedLibraryRoot[]; trash?: NamedLibraryRoot[]; error?: string };
			if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
			setRoots(body.roots);
			setTrash(body.trash ?? []);
		} catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
		finally { setLoading(false); }
	}, []);
	useEffect(() => {
		void refresh();
	}, [refresh]);
	const running = roots.some((root) => root.status === "scanning" || root.status === "embedding");
	useEffect(() => {
		if (!open && !running) return;
		const timer = window.setInterval(() => void refresh(), 3000);
		return () => window.clearInterval(timer);
	}, [open, running, refresh]);
	useEffect(() => {
		const show = () => { setPaths(null); setError(""); setOpen(true); };
		const dropped = (event: Event) => {
			const incoming = (event as CustomEvent<{ paths: string[] }>).detail.paths;
			setPaths(incoming.length === 0 ? null : incoming);
			setOpen(true);
		};
		window.addEventListener(LIBRARY_OPEN_EVENT, show);
		window.addEventListener(LIBRARY_ADDED_EVENT, refresh);
		window.addEventListener(LIBRARY_DROP_EVENT, dropped);
		return () => {
			window.removeEventListener(LIBRARY_OPEN_EVENT, show);
			window.removeEventListener(LIBRARY_ADDED_EVENT, refresh);
			window.removeEventListener(LIBRARY_DROP_EVENT, dropped);
		};
	}, [refresh]);
	const action = async (url: string, method: "POST" | "DELETE" | "PATCH", body?: object) => {
		setBusy(true); setError("");
		try {
			const response = await fetch(url, {
				method,
				...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
			});
			const result = await response.json() as { roots?: NamedLibraryRoot[]; error?: string };
			if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);
			if (result.roots) window.dispatchEvent(new CustomEvent(LIBRARY_ADDED_EVENT, { detail: result }));
			setPaths(null);
			await refresh();
		} catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
		finally { setBusy(false); }
	};
	return <>
		<span hidden data-library-home="" />
		{open && <LibraryDialog title={t(paths ? "recall.library.chooseTitle" : "recall.library.title")} onClose={() => setOpen(false)}>
			{error && <p role="alert" className="mb-3 text-sm text-destructive">
				{error}
			</p>}
			{paths ? <LibraryChoice key={JSON.stringify(paths)} paths={paths} busy={busy}
				onCancel={() => setPaths(null)} onAdd={(extract) => void action("/api/library", "POST", { paths, extract })} />
				: <LibraryPanel roots={roots} trash={trash} onRestore={(id) => void action("/api/library", "PATCH", { id, action: "restore" })} loading={loading} busy={busy} onPaths={setPaths}
					onScan={(id) => void action("/api/library/scan", "POST", id === undefined ? {} : { id })}
					onRemove={(id) => void action(`/api/library?id=${encodeURIComponent(id)}`, "DELETE")} />}
		</LibraryDialog>}
	</>;
}
