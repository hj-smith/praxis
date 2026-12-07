"use client";

import { useEffect, useState } from "react";
import { useAppearance } from "@/components/settings/appearance";
import { useI18n } from "@/lib/i18n";

export function PlotBlock({ source, incomplete }: { source: string; incomplete: boolean }) {
	const { resolvedMode } = useAppearance();
	const { locale } = useI18n();
	const zh = locale.startsWith("zh");
	const key = resolvedMode + ":" + source;
	const [result, setResult] = useState<{ key: string; url?: string; label?: string }>();

	useEffect(() => {
		if (incomplete) return;
		const controller = new AbortController();
		let url: string | undefined;
		void fetch("/api/plot?" + new URLSearchParams({ theme: resolvedMode }), {
			method: "POST", body: source, headers: { "Content-Type": "application/json" }, signal: controller.signal,
		}).then(async (response) => {
			if (!response.ok) throw new Error("Plot request failed");
			const svg = await response.text();
			if (controller.signal.aborted) return;
			url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
			const label = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement.getAttribute("aria-label");
			setResult({ key, url, label: label ?? undefined });
		}).catch(() => {
			if (!controller.signal.aborted) setResult({ key });
		});
		return () => {
			controller.abort();
			if (url) URL.revokeObjectURL(url);
		};
	}, [source, incomplete, key, resolvedMode]);

	const current = result?.key === key && !incomplete ? result : undefined;
	return <figure className="my-3" data-testid="md-plot" aria-busy={!current}>
		{current?.url
			// eslint-disable-next-line @next/next/no-img-element
			? <img src={current.url} alt={current.label ?? (zh ? "定量曲线图" : "Quantitative plot")} className="block h-auto w-full max-w-[580px] rounded-lg" />
			: <p className="rounded-lg border border-border bg-card px-4 py-3 text-sm text-muted-foreground">
				{current ? (zh ? "曲线图无法绘制。" : "The plot could not be drawn.") : (zh ? "正在绘制曲线…" : "Drawing plot…")}
			</p>}
	</figure>;
}
