"use client";

import { useId, useState } from "react";
import Link from "next/link";
import { FolderOpenIcon } from "lucide-react";
import type { LibraryRoot } from "@/src/core";
import { droppedLibraryPaths, pastedLibraryPaths } from "@/components/library-events";
import { libraryReason } from "@/components/library-reasons";
import { useI18n, useT } from "@/lib/i18n";
import { sourceStudyHref } from "@/src/core/source-study";

export function LibraryPanel({ roots, loading, busy, onPaths, onScan, onRemove, trash = [], onRestore }: {
	roots: LibraryRoot[];
	trash?: Array<LibraryRoot & { displayName?: string; trashedAt?: string }>;
	onRestore?: (id: string) => void;
	loading: boolean;
	busy: boolean;
	onPaths: (paths: string[]) => void;
	onScan: (id?: string) => void;
	onRemove: (id: string) => void;
}) {
	const t = useT();
	const { locale } = useI18n();
	const inputId = useId();
	const [text, setText] = useState("");
	const [notice, setNotice] = useState(false);
	const [dragging, setDragging] = useState(false);
	const paths = pastedLibraryPaths(text);
	return (
		<div
			data-testid="library-panel"
			onDragOver={(event) => { event.preventDefault(); event.stopPropagation(); setDragging(true); }}
			onDragLeave={() => setDragging(false)}
			onDrop={(event) => {
				event.preventDefault(); event.stopPropagation(); setDragging(false);
				const dropped = droppedLibraryPaths(event.dataTransfer);
				if (dropped.length === 0) setNotice(true);
				else { setNotice(false); onPaths(dropped); }
			}}
		>
			<p className="text-sm leading-relaxed text-muted-foreground">{t("recall.library.help")}</p>
			<form className={`mt-4 rounded-lg border border-dashed p-4 ${dragging ? "border-primary bg-accent" : "border-border"}`}
				onSubmit={(event) => { event.preventDefault(); onPaths(paths); }}>
				<div className="mb-2 flex items-center gap-2 text-sm font-medium">
					<FolderOpenIcon className="size-4 text-muted-foreground" aria-hidden="true" />
					<label htmlFor={inputId}>{t("recall.library.dropOrPaste")}</label>
				</div>
				<textarea id={inputId} value={text} onChange={(event) => setText(event.target.value)}
					data-testid="library-paths" rows={3} className="lh-field w-full resize-y font-mono text-sm"
					placeholder={t("recall.library.pathPlaceholder")} />
				<p className="mt-1 text-xs text-muted-foreground">{t("recall.library.pathHelp")}</p>
				{notice && <p role="status" className="mt-2 text-sm text-muted-foreground">{t("recall.library.pasteNotice")}</p>}
				<button type="submit" disabled={busy || paths.length === 0} className="lh-button mt-3">
					{t("recall.library.continue")}
				</button>
			</form>
			<div className="mb-2 mt-6 flex items-center justify-between gap-3">
				<h3 className="text-sm font-semibold">{t("recall.library.roots")}</h3>
				<button type="button" onClick={() => onScan()} disabled={busy || roots.length === 0} className="lh-button">
					{t("recall.library.scanAll")}
				</button>
			</div>
			{loading && <p role="status" className="text-sm text-muted-foreground">{t("recall.library.loading")}</p>}
			{!loading && roots.length === 0 && <p className="py-4 text-sm text-muted-foreground">{t("recall.library.empty")}</p>}
			<ul className="divide-y divide-border">
				{roots.map((root) => {
					const chunks = root.files.reduce((sum, file) => sum + file.chunks, 0);
					const embedded = root.files.reduce((sum, file) => sum + file.embedded, 0);
					const problems = root.files.filter((file) => file.status !== "ready");
					const sources = root.files.flatMap(({ filePath, studySourceId }) => studySourceId ? [{ id: studySourceId, filePath }] : []);
					const running = root.status === "scanning" || root.status === "embedding";
					return (
						<li key={root.id} data-library-id={root.id} className="py-4">
							{sources.length === 1 && sources[0]!.filePath === root.path
								? <Link href={sourceStudyHref(sources[0]!.id)} className="break-all text-sm font-medium text-primary hover:underline">{root.path}</Link>
								: <p className="break-all text-sm font-medium">{root.path}</p>}
							{sources.some(({ filePath }) => filePath !== root.path) && <details className="mt-2 text-xs">
								<summary className="cursor-pointer py-1">资料学习</summary>
								<ul className="space-y-1">
									{sources.map(({ id, filePath }) => <li key={id}><Link href={sourceStudyHref(id)}
										className="block break-all py-1 text-primary hover:underline">{filePath.split(/[\\/]/).at(-1)}</Link></li>)}
								</ul>
							</details>}
							<p className="mt-1 text-xs text-muted-foreground">
								{t("recall.library.counts", { files: root.files.length, chunks, embedded })}
							</p>
							<p className="mt-1 text-xs text-muted-foreground">
								{t(`recall.library.status.${root.status}`)} · {t(root.sync ? "recall.library.syncOn" : "recall.library.syncOff")}
							</p>
							<LibraryMode key={String(root.extract ?? false)} root={root} disabled={busy || running} />
							{root.lastScan && <p className="mt-1 text-xs text-muted-foreground">
								{t("recall.library.lastScan", { when: new Date(root.lastScan).toLocaleString(locale), n: root.changed })}
							</p>}
							{running && <div className="mt-2">
								<progress value={root.processed} max={root.total || 1} className="h-2 w-full accent-primary"
									aria-label={t("recall.library.progress", { done: root.processed, total: root.total })} />
								<p role="status" className="text-xs text-muted-foreground">
									{t("recall.library.progress", { done: root.processed, total: root.total })}
								</p>
							</div>}
							{root.error && <p role="alert" className="mt-2 break-words text-xs text-destructive">
								{libraryReason(root.error, t)}
							</p>}
							{problems.length > 0 && <details className="mt-2 text-xs">
								<summary className="cursor-pointer py-1 text-muted-foreground">
									{t("recall.library.problems", { n: problems.length })}
								</summary>
								<ul className="mt-1 space-y-2 rounded-md bg-muted/30 p-3">
									{problems.map((file) => <li key={file.filePath}>
										<p className="break-all">{file.filePath}</p>
										<p className="mt-0.5 break-words text-muted-foreground">
											{t(file.status === "skipped" ? "recall.library.skipped" : "recall.library.failed")}
											{file.reason && ` · ${libraryReason(file.reason, t)}`}
										</p>
									</li>)}
								</ul>
							</details>}
							<div className="mt-3 flex flex-wrap gap-2">
								<button type="button" onClick={() => onScan(root.id)} disabled={busy || running} className="lh-button">
									{t("recall.library.scan")}
								</button>
								<button type="button" onClick={() => onRemove(root.id)} disabled={busy} className="lh-button"
									title={t("recall.library.removeHelp")}>
									{t("recall.library.remove")}
								</button>
							</div>
						</li>
					);
				})}
			</ul>
			{trash.length > 0 && <details className="mt-5 border-t pt-3 text-sm">
				<summary className="cursor-pointer font-medium">资料库回收站（{trash.length}）</summary>
				<ul className="mt-2 divide-y divide-border">
					{trash.map((root) => <li key={root.id} className="flex items-center justify-between gap-3 py-2">
						<span className="min-w-0 break-all">{root.displayName || root.path}</span>
						<button type="button" disabled={busy} className="lh-button shrink-0" onClick={() => onRestore?.(root.id)}>恢复</button>
					</li>)}
				</ul>
			</details>}
			<p className="mt-4 text-xs leading-relaxed text-muted-foreground">{t("recall.library.removeHelp")}</p>
		</div>
	);
}

function LibraryMode({ root, disabled }: { root: LibraryRoot; disabled: boolean }) {
	const t = useT();
	const [extract, setExtract] = useState(root.extract ?? false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");

	async function changeMode(value: boolean) {
		setSaving(true);
		setError("");
		try {
			const response = await fetch("/api/library", {
				method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: root.id, extract: value }),
			});
			if (!response.ok) {
				const body = await response.json() as { error?: string };
				throw new Error(body.error ?? `HTTP ${response.status}`);
			}
			setExtract(value);
		} catch (error) {
			setError((error as Error).message);
		} finally {
			setSaving(false);
		}
	}

	return <div className="mt-2 text-xs">
		<select aria-label={`${t("recall.library.choose")} ${root.path}`} value={String(extract)}
			onChange={(event) => void changeMode(event.target.value === "true")} disabled={disabled || saving}
			className="max-w-full rounded-md border border-border bg-background px-2 py-1 text-muted-foreground">
			<option value="false">{t("recall.library.indexOnly")}</option>
			<option value="true">{t("recall.library.extract")}</option>
		</select>
		{error && <p role="alert" className="mt-1 text-destructive">{t("recall.library.actionFailed")} {error}</p>}
	</div>;
}
