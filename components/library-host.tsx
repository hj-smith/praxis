"use client";

import { useCallback, useEffect, useState } from "react";
import type { LibraryRoot } from "@/src/core";
import { LibraryChoice } from "@/components/library-choice";
import { LibraryDialog } from "@/components/library-dialog";
import { LibraryPanel } from "@/components/library-panel";
import { LIBRARY_DROP_EVENT, LIBRARY_OPEN_EVENT } from "@/components/library-events";
import { useT } from "@/lib/i18n";

export function LibraryHost() {
	const t = useT();
	const [open, setOpen] = useState(false);
	const [paths, setPaths] = useState<string[] | null>(null);
	const [roots, setRoots] = useState<LibraryRoot[]>([]);
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<"load" | "action" | null>(null);
	const refresh = useCallback(async () => {
		try {
			const response = await fetch("/api/library", { cache: "no-store" });
			if (!response.ok) throw new Error("Library request failed");
			const body = await response.json() as { roots: LibraryRoot[] };
			setRoots(body.roots);
			setError((value) => value === "load" ? null : value);
		} catch { setError("load"); }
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
		const show = () => { setPaths(null); setOpen(true); };
		const dropped = (event: Event) => {
			const incoming = (event as CustomEvent<{ paths: string[] }>).detail.paths;
			setPaths(incoming.length === 0 ? null : incoming);
			setOpen(true);
		};
		window.addEventListener(LIBRARY_OPEN_EVENT, show);
		window.addEventListener(LIBRARY_DROP_EVENT, dropped);
		return () => {
			window.removeEventListener(LIBRARY_OPEN_EVENT, show);
			window.removeEventListener(LIBRARY_DROP_EVENT, dropped);
		};
	}, []);
	const action = async (url: string, method: "POST" | "DELETE", body?: object) => {
		setBusy(true); setError(null);
		try {
			const response = await fetch(url, {
				method,
				...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
			});
			if (!response.ok) throw new Error("Library action failed");
			setPaths(null);
			await refresh();
		} catch { setError("action"); }
		finally { setBusy(false); }
	};
	return <>
		<span hidden data-library-home="" />
		{open && <LibraryDialog title={t(paths ? "recall.library.chooseTitle" : "recall.library.title")} onClose={() => setOpen(false)}>
			{error && <p role="alert" className="mb-3 text-sm text-destructive">
				{t(error === "load" ? "recall.library.loadFailed" : "recall.library.actionFailed")}
			</p>}
			{paths ? <LibraryChoice key={JSON.stringify(paths)} paths={paths} busy={busy}
				onCancel={() => setPaths(null)} onAdd={(extract) => void action("/api/library", "POST", { paths, extract })} />
				: <LibraryPanel roots={roots} loading={loading} busy={busy} onPaths={setPaths}
					onScan={(id) => void action("/api/library/scan", "POST", id === undefined ? {} : { id })}
					onRemove={(id) => void action(`/api/library?id=${encodeURIComponent(id)}`, "DELETE")} />}
		</LibraryDialog>}
	</>;
}
