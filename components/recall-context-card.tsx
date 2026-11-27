"use client";

import { useId, useState } from "react";
import { ChevronRightIcon } from "lucide-react";
import type { RecallResult } from "@/src/core";
import { RecallReasons, RecallSource } from "@/components/recall-result";
import { useT } from "@/lib/i18n";

export interface RecallContextData {
	recallResults: RecallResult[];
	recallPhase?: string;
	recallTrigger?: string;
}

export function RecallContextCard({ data }: { data: RecallContextData }) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const bodyId = useId();
	return (
		<div data-testid="recall-context-card" className="my-1">
			<button
				type="button"
				aria-expanded={open}
				aria-controls={bodyId}
				onClick={() => setOpen((value) => !value)}
				className="flex w-full items-center gap-2 rounded-lg border border-dashed border-border/70 px-3 py-2
					text-left text-xs text-muted-foreground transition-colors hover:text-foreground
					focus-visible:outline-2 focus-visible:outline-ring"
			>
				<ChevronRightIcon aria-hidden="true" className={`size-3.5 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
				<span>{data.recallPhase === "prerequisite"
					? t("recall.prerequisiteContext")
					: t("recall.context", { n: data.recallResults.length })}</span>
			</button>
			{open && (
				<div id={bodyId} data-testid="recall-context-body" className="mt-1 rounded-lg border border-dashed border-border/70 px-4">
					{data.recallResults.map((result) => (
						<article key={`${result.kind}-${result.id}`} className="border-b border-border py-3 last:border-0">
							<h3 className="break-words text-sm font-medium">{result.title}</h3>
							<p className="mt-1 whitespace-pre-wrap break-words text-xs leading-relaxed">{result.snippet}</p>
							<RecallReasons result={result} />
							<RecallSource result={result} />
						</article>
					))}
				</div>
			)}
		</div>
	);
}
