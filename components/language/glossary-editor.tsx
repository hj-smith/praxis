"use client";
import { useEffect, useRef, useState } from "react";
import { Download, Plus, RotateCcw, Trash2, Upload, X } from "lucide-react";
import { useT } from "@/lib/i18n";

interface Term { source: string; target: string; note?: string; trashedAt?: string }

/** One CSV row → cells (quotes and doubled quotes, comma or tab separated). */
function csvCells(line: string): string[] {
	const cells: string[] = []; let cell = ""; let quoted = false;
	for (let i = 0; i < line.length; i++) {
		const c = line[i]!;
		if (quoted) { if (c === '"' && line[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c; }
		else if (c === '"') quoted = true;
		else if (c === "," || c === "\t") { cells.push(cell); cell = ""; }
		else cell += c;
	}
	cells.push(cell);
	return cells.map((x) => x.trim());
}
const csvField = (s: string) => /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;

/** The translation glossary editor (ZX-07): terms with fixed translations, CSV in and out. */
export function GlossaryEditor() {
	const t = useT();
	const [terms, setTerms] = useState<Term[]>();
	const [saved, setSaved] = useState(false);
	const [notice, setNotice] = useState("");
	const [saveError, setSaveError] = useState("");
	const [showTrash, setShowTrash] = useState(false);
	const fileRef = useRef<HTMLInputElement>(null);
	useEffect(() => {
		void fetch("/api/language/glossary").then(async (r) => {
			const body = await r.json() as { terms?: Term[]; error?: string };
			if (!r.ok) { setNotice(body.error ?? `${r.status}`); return; }
			setTerms(body.terms ?? []);
		});
	}, []);
	// Autosave shortly after the last change: no reliance on blur, so a term typed and left is never lost.
	const loaded = useRef(false);
	useEffect(() => {
		if (!terms) return;
		if (!loaded.current) { loaded.current = true; return; }
		const timer = setTimeout(() => {
			void fetch("/api/language/glossary", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ terms }) })
				.then(async (r) => {
					if (!r.ok) throw new Error(((await r.json().catch(() => null)) as { error?: string } | null)?.error ?? `${r.status}`);
					setSaveError(""); setSaved(true); setTimeout(() => setSaved(false), 1500);
				})
				.catch((error: unknown) => setSaveError(t("words.glossarySaveFailed", { reason: error instanceof Error ? error.message : String(error) })));
		}, 600);
		return () => clearTimeout(timer);
	}, [terms]);
	const edit = (i: number, patch: Partial<Term>) => setTerms((list) => list!.map((term, j) => j === i ? { ...term, ...patch } : term));
	const importCsv = async (file: File) => {
		const rows = (await file.text()).replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim()).map(csvCells);
		const body = rows[0] && /^(term|source|原文)$/i.test(rows[0][0] ?? "") ? rows.slice(1) : rows;
		// Every row comes in, appended: a row without a translation is a draft to finish,
		// and a term already in the list may have a second rendering worth keeping.
		const incoming = body.filter((r) => r.some(Boolean)).map((r) => ({ source: r[0] ?? "", target: r[1] ?? "", ...(r[2] ? { note: r[2] } : {}) }));
		setTerms([...(terms ?? []), ...incoming]);
		const missing = incoming.filter((r) => !r.source || !r.target).length;
		setNotice(t("words.importedRows", { count: incoming.length, missing }));
	};
	const exportCsv = () => {
		const text = "﻿原文,译法,备注\n" + (terms ?? []).map((x) => [x.source, x.target, x.note ?? ""].map(csvField).join(",")).join("\n");
		const a = document.createElement("a");
		a.href = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
		a.download = "Praxis_术语表.csv"; a.click(); URL.revokeObjectURL(a.href);
	};
	if (!terms) return notice ? <p role="alert" className="text-sm text-error">{notice}</p> : null;
	const trash = terms.flatMap((term, i) => term.trashedAt ? [{ term, i }] : []);
	return (
		<>
			<p className="text-sm text-muted-foreground">{t("words.glossaryHint")}</p>
			<div className="mt-4 overflow-x-auto">
				<table className="w-full text-sm">
					<thead><tr className="text-left text-xs text-muted-foreground"><th className="py-1 pr-2 font-normal">{t("words.term")}</th><th className="py-1 pr-2 font-normal">{t("words.termTarget")}</th><th className="py-1 pr-2 font-normal">{t("words.note")}</th><th /></tr></thead>
					<tbody>
						{terms.map((term, i) => term.trashedAt ? null : (
							<tr key={i} data-testid="glossary-row">
								<td className="py-1 pr-2"><input className="h-8 w-full rounded-md border bg-transparent px-2" value={term.source} onChange={(e) => edit(i, { source: e.target.value })} /></td>
								<td className="py-1 pr-2"><input className="h-8 w-full rounded-md border bg-transparent px-2" value={term.target} onChange={(e) => edit(i, { target: e.target.value })} /></td>
								<td className="py-1 pr-2"><input className="h-8 w-full rounded-md border bg-transparent px-2" value={term.note ?? ""} onChange={(e) => edit(i, { note: e.target.value })} /></td>
								<td className="py-1"><button type="button" className="rounded p-1 text-muted-foreground hover:bg-accent" aria-label={t("words.removeTerm")} onClick={() => edit(i, { trashedAt: new Date().toISOString() })}><X className="size-4" /></button></td>
							</tr>
						))}
					</tbody>
				</table>
				{terms.length === trash.length && <p className="mt-2 text-sm text-muted-foreground">{t("words.glossaryEmpty")}</p>}
			</div>
			<div className="mt-4 flex flex-wrap items-center gap-2">
				<button type="button" className="lh-button inline-flex items-center gap-1" onClick={() => setTerms([...terms, { source: "", target: "" }])}><Plus className="size-4" />{t("words.addTerm")}</button>
				<button type="button" className="lh-button inline-flex items-center gap-1" onClick={() => fileRef.current?.click()}><Upload className="size-4" />{t("words.importCsv")}</button>
				<button type="button" className="lh-button inline-flex items-center gap-1" onClick={exportCsv}><Download className="size-4" />{t("words.exportCsv")}</button>
				{trash.length > 0 && <button type="button" className="lh-button inline-flex items-center gap-1" onClick={() => setShowTrash(!showTrash)} data-testid="glossary-trash-toggle"><Trash2 className="size-4" />{t("words.glossaryTrash", { count: trash.length })}</button>}
				{saved && <span className="text-sm text-muted-foreground">{t("words.glossarySaved")}</span>}
				<input ref={fileRef} type="file" accept=".csv,.tsv,.txt" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void importCsv(f); e.target.value = ""; }} />
			</div>
			{notice && <p role="status" className="mt-2 text-sm text-muted-foreground" data-testid="glossary-notice">{notice}</p>}
			{saveError && <p role="alert" className="mt-2 text-sm text-error" data-testid="glossary-save-error">{saveError}</p>}
			{showTrash && trash.length > 0 && (
				<ul className="mt-3 space-y-1 text-sm" data-testid="glossary-trash">
					{trash.map(({ term, i }) => (
						<li key={i} className="flex items-center gap-2">
							<span className="min-w-0 flex-1 truncate">{term.source || "—"} → {term.target || "—"}{term.note ? `（${term.note}）` : ""}</span>
							<button type="button" className="rounded p-1 text-muted-foreground hover:bg-accent" aria-label={t("words.restoreTerm")} title={t("words.restoreTerm")} onClick={() => edit(i, { trashedAt: undefined })}><RotateCcw className="size-4" /></button>
							<button type="button" className="rounded p-1 text-muted-foreground hover:bg-accent" aria-label={t("words.purgeTerm")} title={t("words.purgeTerm")} onClick={() => { if (window.confirm(t("words.purgeConfirm"))) setTerms(terms.filter((_, j) => j !== i)); }}><X className="size-4" /></button>
						</li>
					))}
				</ul>
			)}
		</>
	);
}
