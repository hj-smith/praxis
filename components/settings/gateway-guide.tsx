"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { notifySettingsSaved } from "@/components/settings-signal";

interface GatewayProbe {
	detected: boolean;
	baseUrl: string;
	modelsCount: number;
	sampleModels: string[];
	alreadyAdded: boolean;
	websiteUrl: string;
}

export function GatewayGuide({
	onConnected,
	onAddManual,
}: {
	onConnected?: () => void;
	onAddManual?: () => void;
}) {
	const [probe, setProbe] = useState<GatewayProbe | null>(null);
	const [checking, setChecking] = useState(false);
	const [connecting, setConnecting] = useState(false);
	const [note, setNote] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const check = useCallback(async () => {
		setChecking(true);
		setError(null);
		try {
			const res = await fetch("/api/model-services/gateway", { cache: "no-store" });
			const body = (await res.json()) as GatewayProbe & { error?: string };
			if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
			setProbe(body);
		} catch (cause) {
			setProbe(null);
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setChecking(false);
		}
	}, []);

	useEffect(() => {
		void check();
	}, [check]);

	async function connectMagpie() {
		setConnecting(true);
		setError(null);
		setNote(null);
		try {
			const res = await fetch("/api/model-services/gateway", { method: "POST" });
			const body = (await res.json().catch(() => null)) as { modelCount?: number; error?: string } | null;
			if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
			setNote(`已接入 Magpie 模型网关并拉取 ${body?.modelCount ?? 0} 个模型。`);
			notifySettingsSaved("models");
			onConnected?.();
			await check();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setConnecting(false);
		}
	}

	return (
		<div className="space-y-2 rounded-md border border-border bg-muted/20 p-3 text-xs" data-testid="gateway-guide">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="font-medium text-foreground">接入模型网关（可选）</span>
				<Button type="button" size="xs" variant="outline" disabled={checking} onClick={() => void check()}>
					{checking ? "探测中…" : "重新探测"}
				</Button>
			</div>

			{probe?.detected ? (
				<div className="flex flex-wrap items-center justify-between gap-2">
					<p className="text-muted-foreground">
						已检测到本机 Magpie 网关（{probe.baseUrl}，共 {probe.modelsCount} 个模型
						{probe.sampleModels.length > 0 ? `：${probe.sampleModels.slice(0, 3).join("、")}…` : ""}）。
					</p>
					{probe.alreadyAdded ? (
						<span className="rounded-sm bg-accent px-2 py-0.5 text-[11px] text-foreground">已接入</span>
					) : (
						<Button type="button" size="xs" disabled={connecting} data-testid="connect-magpie-btn" onClick={() => void connectMagpie()}>
							{connecting ? "接入中…" : "一键接入 Magpie"}
						</Button>
					)}
				</div>
			) : (
				<div className="space-y-1.5 text-muted-foreground">
					<p>
						要把多家模型订阅或账号接入本机 OpenAI 兼容接口，可以安装{" "}
						<a href={probe?.websiteUrl ?? "https://usemagpie.ai"} target="_blank" rel="noreferrer" className="text-foreground underline underline-offset-2">
							Magpie（{probe?.websiteUrl ?? "https://usemagpie.ai"}）↗
						</a>
						，启动后点「重新探测」即可一键接入并同步模型列表。
					</p>
					<p>
						也可以用其他 OpenAI 兼容网关（LiteLLM、OpenRouter、new-api 等），填地址和密钥即可。
						{onAddManual && (
							<button type="button" onClick={onAddManual} className="ml-1.5 text-foreground underline underline-offset-2 hover:opacity-80">
								立即添加自定义网关
							</button>
						)}
					</p>
				</div>
			)}

			{note && <p role="status" className="text-foreground">{note}</p>}
			{error && <p role="alert" className="text-error">{error}</p>}
		</div>
	);
}
