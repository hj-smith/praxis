"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { useI18n } from "@/lib/i18n";

interface ExternalCliSnapshot {
	antigravity: {
		enabled: boolean;
		explicitlyDisabled: boolean;
		autoEnabled: boolean;
		installed: boolean;
		signedIn: boolean;
		status: { state: string; models?: { id: string; label: string }[]; error?: string };
		installUrl: string;
	};
	claudeCode: {
		enabled: boolean;
		installed: boolean;
		signedIn: boolean;
		status: { state: string; version: string | null; minimumVersion: string };
		installUrl: string;
	};
}

export function ExternalCliGuide({ compact = false, onEnabled }: { compact?: boolean; onEnabled?: () => void }) {
	const { locale } = useI18n();
	const zh = locale === "zh-CN";
	const [data, setData] = useState<ExternalCliSnapshot | null>(null);
	const [checking, setChecking] = useState(false);
	const [busy, setBusy] = useState<"antigravity" | "claudeCode" | null>(null);
	const [error, setError] = useState<string | null>(null);

	const inspect = useCallback(async (signal?: AbortSignal) => {
		setChecking(true);
		setError(null);
		try {
			const res = await fetch("/api/external-cli", { cache: "no-store", signal });
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const body = (await res.json()) as ExternalCliSnapshot;
			if (!signal?.aborted) {
				setData(body);
				if (body.antigravity?.autoEnabled) {
					notifySettingsSaved("antigravity");
					notifySettingsSaved("keys");
					onEnabled?.();
				}
			}
		} catch {
			if (!signal?.aborted) setData(null);
		} finally {
			if (!signal?.aborted) setChecking(false);
		}
	}, [onEnabled]);

	useEffect(() => {
		const controller = new AbortController();
		void inspect(controller.signal);
		return () => controller.abort();
	}, [inspect]);

	useSettingsSaved((section) => {
		if (section === "antigravity" || section === "claudeCode") void inspect();
	});

	async function enableCli(target: "antigravity" | "claudeCode", enabled: boolean) {
		setBusy(target);
		setError(null);
		try {
			const res = await fetch(`/api/settings/${target}`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled }),
			});
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			notifySettingsSaved(target);
			notifySettingsSaved("keys");
			onEnabled?.();
			await inspect();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(null);
		}
	}

	const agy = data?.antigravity;
	const claude = data?.claudeCode;

	return (
		<div
			data-testid="external-cli-guide"
			className={`space-y-2.5 rounded-md border border-border bg-background/60 ${compact ? "p-3" : "p-3.5"}`}
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div>
					<p className="font-ui text-xs font-medium text-foreground">
						{zh ? "用你自己的 Antigravity / Claude Code" : "Use your own Antigravity / Claude Code"}
					</p>
					<p className="text-[11px] text-muted-foreground">
						{zh
							? "不额外配 API Key，直接用你本机已登录的订阅 CLI 讲课与口语直听。"
							: "Use your signed-in local CLIs for lessons and direct spoken-audio coaching without extra API keys."}
					</p>
				</div>
				<Button type="button" size="xs" variant="outline" disabled={checking} onClick={() => void inspect()}>
					{checking ? (zh ? "检测中…" : "Checking…") : (zh ? "重新检测" : "Re-check")}
				</Button>
			</div>

			<div className="space-y-2 text-xs">
				<div className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-border/70 px-2.5 py-2" data-testid="guide-antigravity-row">
					<div className="min-w-0 flex-1 space-y-0.5">
						<div className="flex flex-wrap items-center gap-2">
							<span className="font-medium text-foreground">Antigravity CLI</span>
							<span className="text-[11px] text-muted-foreground">
								{!agy ? (checking ? (zh ? "正在检测…" : "Detecting…") : (zh ? "等待检测" : "Not checked"))
									: agy.enabled && agy.signedIn ? (zh ? "已启用 · 已登录（Gemini Neon/Hydrogen、Claude；口语直听已开启）" : "Enabled · Signed in (Gemini & Claude + direct speech)")
									: agy.signedIn ? (zh ? "已安装 · 已登录" : "Installed · Signed in")
									: agy.installed ? (zh ? "已安装 · 尚未登录" : "Installed · Not signed in")
									: (zh ? "未安装" : "Not installed")}
							</span>
						</div>
						{agy && !agy.installed && (
							<p className="text-[11px] text-muted-foreground">
								{zh
									? "安装独立版 Antigravity CLI 并登录后，即可使用 Gemini（Neon / Hydrogen）与 Claude 模型，且自动开启外语口语直听。"
									: "Install the standalone Antigravity CLI and sign in to unlock Gemini/Claude models and direct speech coaching."}{" "}
								<a href={agy.installUrl} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">
									{zh ? "官方安装说明 ↗" : "Official setup ↗"}
								</a>
							</p>
						)}
						{agy && agy.installed && !agy.signedIn && (
							<p className="text-[11px] text-muted-foreground">
								{zh ? "请在终端运行 agy 完成登录，然后点右上角「重新检测」。" : "Run agy in a terminal to sign in, then click Re-check."}
							</p>
						)}
					</div>
					{agy?.signedIn && (
						agy.enabled ? (
							<Button type="button" size="xs" variant="outline" disabled={busy !== null} onClick={() => void enableCli("antigravity", false)}>
								{zh ? "停用" : "Disable"}
							</Button>
						) : (
							<Button type="button" size="xs" disabled={busy !== null} data-testid="enable-antigravity-btn" onClick={() => void enableCli("antigravity", true)}>
								{busy === "antigravity" ? (zh ? "启用中…" : "Enabling…") : (zh ? "一键启用" : "Enable")}
							</Button>
						)
					)}
				</div>

				<div className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-border/70 px-2.5 py-2" data-testid="guide-claude-row">
					<div className="min-w-0 flex-1 space-y-0.5">
						<div className="flex flex-wrap items-center gap-2">
							<span className="font-medium text-foreground">Claude Code CLI</span>
							<span className="text-[11px] text-muted-foreground">
								{!claude ? (checking ? (zh ? "正在检测…" : "Detecting…") : (zh ? "等待检测" : "Not checked"))
									: claude.enabled && claude.signedIn ? (zh ? "已启用 · 已登录（Claude Opus / Sonnet / Haiku）" : "Enabled · Signed in (Claude models)")
									: claude.signedIn ? (zh ? "已安装 · 已登录" : "Installed · Signed in")
									: claude.installed ? (zh ? "已安装 · 尚未登录" : "Installed · Not signed in")
									: (zh ? "未安装" : "Not installed")}
							</span>
						</div>
						{claude && !claude.installed && (
							<p className="text-[11px] text-muted-foreground">
								{zh
									? "安装并登录 Claude Code CLI 后，即可直接选用 Claude（Opus / Sonnet / Haiku）模型。"
									: "Install and sign in to Claude Code CLI to use Claude Opus, Sonnet, and Haiku models."}{" "}
								<a href={claude.installUrl} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">
									{zh ? "官方安装说明 ↗" : "Official setup ↗"}
								</a>
							</p>
						)}
						{claude && claude.installed && !claude.signedIn && (
							<p className="text-[11px] text-muted-foreground">
								{zh ? "请在终端运行 claude 完成登录，然后点右上角「重新检测」。" : "Run claude in a terminal to sign in, then click Re-check."}
							</p>
						)}
					</div>
					{claude?.signedIn && (
						claude.enabled ? (
							<Button type="button" size="xs" variant="outline" disabled={busy !== null} onClick={() => void enableCli("claudeCode", false)}>
								{zh ? "停用" : "Disable"}
							</Button>
						) : (
							<Button type="button" size="xs" disabled={busy !== null} data-testid="enable-claude-btn" onClick={() => void enableCli("claudeCode", true)}>
								{busy === "claudeCode" ? (zh ? "启用中…" : "Enabling…") : (zh ? "一键启用" : "Enable")}
							</Button>
						)
					)}
				</div>
			</div>

			{error && <p role="alert" className="text-xs text-error">{error}</p>}
		</div>
	);
}
