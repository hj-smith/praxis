"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { sourceResponseError } from "@/components/source-directory";
import type { ImageSourceMode } from "@/src/core";

interface IllustrateConfigView {
	source: ImageSourceMode;
	baseUrl: string;
	model: string;
	customKeyPresent: boolean;
	customKeyMasked: string | null;
	openaiKeyPresent: boolean;
	envConfigured: boolean;
	envBaseUrl: string;
	discoveredImageModels?: { provider: string; id: string; label: string; offline?: boolean }[];
	autoModel?: string | null;
}

export function IllustrateSettingsSection() {
	const [cfg, setCfg] = useState<IllustrateConfigView | null>(null);
	const [source, setSource] = useState<ImageSourceMode>("auto");
	const [baseUrl, setBaseUrl] = useState("");
	const [model, setModel] = useState("");
	const [apiKey, setApiKey] = useState("");
	const [busy, setBusy] = useState(false);
	const [status, setStatus] = useState<string | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [error, setError] = useState<{ reason: string; action: "save" | "clearKey" } | null>(null);

	const load = useCallback(async () => {
		setLoadError(null);
		try {
			const res = await fetch("/api/illustrate/config", { cache: "no-store" });
			if (!res.ok) throw await sourceResponseError(res);
			const body = (await res.json()) as IllustrateConfigView;
			setCfg(body);
			setSource(body.source);
			setBaseUrl(body.baseUrl);
			setModel(body.model);
		} catch (cause) {
			setLoadError(cause instanceof Error ? cause.message : String(cause));
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	useSettingsSaved((section) => {
		if (section === "keys" || section === "illustrate") void load();
	});

	async function save() {
		setBusy(true);
		setError(null);
		setStatus(null);
		try {
			if (source === "custom" && apiKey.trim()) {
				const keyRes = await fetch("/api/keys/LH_IMAGE_API_KEY", {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ value: apiKey.trim() }),
				});
				if (!keyRes.ok) throw await sourceResponseError(keyRes);
				setApiKey("");
			}
			const res = await fetch("/api/settings/illustrate", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					source,
					...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
					...(model.trim() ? { model: model.trim() } : {}),
				}),
			});
			if (!res.ok) throw await sourceResponseError(res);
			notifySettingsSaved("illustrate");
			await load();
			setStatus("AI 配图设置已保存。");
		} catch (cause) {
			setError({ reason: cause instanceof Error ? cause.message : String(cause), action: "save" });
		} finally {
			setBusy(false);
		}
	}

	async function clearCustomKey() {
		setBusy(true);
		setError(null);
		try {
			const response = await fetch("/api/keys/LH_IMAGE_API_KEY", { method: "DELETE" });
			if (!response.ok) throw await sourceResponseError(response);
			await load();
		} catch (cause) {
			setError({ reason: cause instanceof Error ? cause.message : String(cause), action: "clearKey" });
		} finally {
			setBusy(false);
		}
	}

	return (
		<section className="space-y-3 rounded-md border border-border px-4 py-3" data-testid="illustrate-settings">
			<div>
				<h3 className="font-ui text-sm font-medium">AI 配图来源</h3>
				<p className="text-xs text-muted-foreground">
					决定课程里的「AI 配图」走哪条图片生成接口（无需环境变量，直接在界面设置即可）。
				</p>
			</div>

			{loadError && <div className="flex flex-wrap items-center gap-2">
				<span role="alert" className="min-w-0 whitespace-pre-wrap break-words text-xs text-error">{loadError}</span>
				<Button type="button" size="xs" variant="outline" onClick={() => void load()}>重试</Button>
			</div>}
			{cfg && <>
			<div className="space-y-2 text-xs">
				<label className="block space-y-1">
					<span className="font-medium text-foreground">图片来源</span>
					<select
						aria-label="AI 配图来源"
						data-testid="illustrate-source-select"
						className="lh-field w-full"
						value={source}
						disabled={busy}
						onChange={(e) => setSource(e.target.value as ImageSourceMode)}
					>
						<option value="auto">自动选择（环境变量 / 自定义接口 / 模型服务网关 → 已填的 OpenAI 密钥）</option>
						<option value="openai">使用已填的 OpenAI 密钥调官方图片模型</option>
						<option value="custom">自定义 OpenAI 兼容图片接口（填地址和密钥）</option>
						<option value="env">环境变量（高级选项：LH_MAGPIE_BASE_URL）</option>
					</select>
				</label>

				{source === "auto" && (
					<p className="rounded-sm bg-muted/40 p-2.5 text-muted-foreground">
						{cfg.autoModel
							? `自动模式当前可用图片模型：${cfg.autoModel}`
							: "自动模式当前未从已配置网关检测到图片生成模型（可在「模型服务 → 默认模型分配 → 配图模型」中手动指定，或切换下方图片来源）。"}
					</p>
				)}

				{(source === "openai" || (source === "auto" && cfg.openaiKeyPresent && !baseUrl)) && (
					<div className="space-y-2 rounded-sm bg-muted/40 p-2.5">
						<p className="text-muted-foreground">
							OpenAI 密钥状态：{cfg.openaiKeyPresent ? "已填写，可直接调用官方图片模型" : "尚未填写（请在下方「模型 API 密钥」添加 OpenAI）"}
						</p>
						<label className="block space-y-1">
							<span>图片模型（留空自动选择）</span>
							<input
								type="text"
								className="lh-field w-full"
								value={model}
								placeholder="留空自动选择（OpenAI 官方默认 gpt-image-1）"
								data-testid="illustrate-model-input"
								onChange={(e) => setModel(e.target.value)}
							/>
						</label>
					</div>
				)}

				{source === "custom" && (
					<div className="space-y-2 rounded-sm bg-muted/40 p-2.5">
						<label className="block space-y-1">
							<span>图片接口 Base URL</span>
							<input
								type="text"
								className="lh-field w-full font-mono"
								value={baseUrl}
								placeholder="https://api.example.com/v1"
								data-testid="illustrate-baseurl-input"
								onChange={(e) => setBaseUrl(e.target.value)}
							/>
						</label>
						<label className="block space-y-1">
							<span>接口 API Key（可选，留空保留已存密钥）</span>
							<div className="flex items-center gap-2">
								<input
									type="password"
									className="lh-field min-w-0 flex-1 font-mono"
									value={apiKey}
									placeholder={cfg.customKeyPresent ? `已保存 ${cfg.customKeyMasked ?? ""}` : "sk-..."}
									data-testid="illustrate-key-input"
									onChange={(e) => setApiKey(e.target.value)}
								/>
								{cfg.customKeyPresent && (
									<Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => void clearCustomKey()}>
										清除密钥
									</Button>
								)}
							</div>
						</label>
						<label className="block space-y-1">
							<span>模型 ID（留空自动发现可用图片模型）</span>
							<input
								type="text"
								list="illustrate-discovered-models"
								className="lh-field w-full font-mono"
								value={model}
								placeholder={cfg.autoModel ? `自动（当前：${cfg.autoModel}）` : "留空自动发现，或手动填写图片模型 ID"}
								data-testid="illustrate-custom-model-input"
								onChange={(e) => setModel(e.target.value)}
							/>
							{(cfg.discoveredImageModels?.length ?? 0) > 0 && (
								<datalist id="illustrate-discovered-models">
									{cfg.discoveredImageModels!.map((m) => (
										<option key={`${m.provider}:${m.id}`} value={m.id}>{m.label}</option>
									))}
								</datalist>
							)}
						</label>
					</div>
				)}

				{source === "env" && (
					<p className="rounded-sm bg-muted/40 p-2.5 text-muted-foreground">
						{cfg.envConfigured
							? `已检测到环境变量接口：${cfg.envBaseUrl}`
							: "高级选项：需在启动前设置 LH_MAGPIE_BASE_URL 与 LH_MAGPIE_API_KEY。"}
					</p>
				)}
			</div>

			<div className="flex flex-wrap items-center gap-3">
				<Button type="button" size="xs" disabled={busy} data-testid="illustrate-save" onClick={() => void save()}>
					{busy ? "保存中…" : "保存 AI 配图设置"}
				</Button>
				{status && <span role="status" className="text-xs text-muted-foreground">{status}</span>}
				{error && <>
					<span role="alert" className="min-w-0 whitespace-pre-wrap break-words text-xs text-error">{error.reason}</span>
					<Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => void (error.action === "save" ? save() : clearCustomKey())}>重试</Button>
				</>}
			</div>
			</>}
		</section>
	);
}
