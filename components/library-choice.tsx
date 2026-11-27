"use client";

import { useState } from "react";
import { useT } from "@/lib/i18n";

export function LibraryChoice({ paths, busy, onAdd, onCancel }: {
	paths: string[];
	busy: boolean;
	onAdd: (extract: boolean) => void;
	onCancel: () => void;
}) {
	const t = useT();
	const [extract, setExtract] = useState(false);
	return (
		<form data-testid="library-choice" onSubmit={(event) => { event.preventDefault(); onAdd(extract); }}>
			<p className="text-sm text-muted-foreground">{t("recall.library.pathCount", { n: paths.length })}</p>
			<ul className="my-3 max-h-32 overflow-y-auto rounded-md border bg-muted/30 p-3 text-xs">
				{paths.map((path, index) => <li key={`${index}-${path}`} className="break-all py-0.5">{path}</li>)}
			</ul>
			<fieldset className="space-y-2">
				<legend className="mb-2 text-sm font-medium">{t("recall.library.choose")}</legend>
				{([false, true] as const).map((choice) => (
					<label key={String(choice)} className="flex cursor-pointer items-start gap-3 rounded-md border p-3 hover:bg-accent">
						<input type="radio" name="library-mode" value={String(choice)} checked={extract === choice}
							onChange={() => setExtract(choice)} className="mt-1 accent-primary" />
						<span>
							<span className="block text-sm font-medium">
								{t(choice ? "recall.library.extract" : "recall.library.indexOnly")}
							</span>
							<span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
								{t(choice ? "recall.library.extractHelp" : "recall.library.indexHelp")}
							</span>
						</span>
					</label>
				))}
			</fieldset>
			<div className="mt-5 flex flex-wrap justify-end gap-2">
				<button type="button" onClick={onCancel} className="lh-button">{t("recall.library.back")}</button>
				<button type="submit" disabled={busy} className="lh-button lh-button-primary" data-library-autofocus>
					{t(busy ? "recall.library.adding" : "recall.library.add")}
				</button>
			</div>
		</form>
	);
}
