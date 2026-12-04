"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import type { PairedDevice, PairingCode, PairingState } from "@/src/server/device-pairing";
import { SettingsRow, Toggle } from "./controls.tsx";

const API = "/api/device-pair";
const SWITCH_LABEL = "允许我的手机连接此电脑";
const timeFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });

async function requestPairing<T>(endpoint: string, init?: RequestInit): Promise<T> {
	const response = await fetch(API + endpoint, init);
	if (!response.ok) throw new Error(String(response.status));
	return response.json() as Promise<T>;
}

export function DevicePairingSection() {
	const [state, setState] = useState<PairingState>();
	const [code, setCode] = useState<PairingCode>();
	const [now, setNow] = useState(0);
	const [busy, setBusy] = useState(false);
	const [copied, setCopied] = useState(false);
	const [error, setError] = useState("");
	const [unavailable, setUnavailable] = useState(false);
	const [origin, setOrigin] = useState("");
	const enabled = state?.enabled;
	const secondsLeft = code ? Math.max(0, Math.ceil((Date.parse(code.expiresAt) - now) / 1000)) : 0;
	const codeVisible = !!state?.enabled && !!code && secondsLeft > 0;

	useEffect(() => {
		setOrigin(window.location.origin);
	}, []);

	useEffect(() => {
		if (busy || unavailable) return;
		const controller = new AbortController();
		async function refresh() {
			try {
				const status = await requestPairing<PairingState>("/status", { signal: controller.signal });
				if (controller.signal.aborted) return;
				setState(status);
				if (!status.enabled) setCode(undefined);
			} catch (cause) {
				if (controller.signal.aborted) return;
				if (cause instanceof Error && cause.message === "403") setUnavailable(true);
				else if (enabled === undefined) setError("读取配对设置失败，请重新打开设置。");
			}
		}
		void refresh();
		const interval = enabled ? window.setInterval(refresh, 5000) : undefined;
		return () => {
			controller.abort();
			window.clearInterval(interval);
		};
	}, [busy, enabled, unavailable]); // Refresh on mount, after writes, and while pairing is enabled.

	useEffect(() => {
		if (!codeVisible) return;
		const id = window.setInterval(() => setNow(Date.now()), 250);
		return () => window.clearInterval(id);
	}, [codeVisible]);

	async function change(action: () => Promise<void>, failure: string) {
		setBusy(true);
		setError("");
		try { await action(); }
		catch { setError(failure); }
		finally { setBusy(false); }
	}

	function toggle(enabled: boolean) {
		void change(async () => {
			const reply = await requestPairing<{ enabled: boolean }>("/settings", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled }),
			});
			setState(previous => previous && { ...previous, enabled: reply.enabled });
			if (!reply.enabled) setCode(undefined);
		}, "更新配对开关失败，请重试。");
	}

	function generate() {
		void change(async () => {
			const next = await requestPairing<PairingCode>("/codes", { method: "POST" });
			setCopied(false);
			setNow(Date.now());
			setCode(next);
		}, "生成配对码失败，请重试。");
	}

	function revoke(id: string) {
		void change(async () => {
			const { device } = await requestPairing<{ device: PairedDevice }>(`/devices/${encodeURIComponent(id)}`, { method: "DELETE" });
			setState(previous => previous && {
				...previous,
				devices: previous.devices.map(entry => entry.id === id ? device : entry),
			});
		}, "撤销设备失败，请重试。");
	}

	async function copy(value: string) {
		setError("");
		try {
			await navigator.clipboard.writeText(value);
			setCopied(true);
		} catch {
			setError("复制失败，可以选中配对码手动复制。");
		}
	}

	return (
		<section className="space-y-3 rounded-md border border-border px-4 py-3">
			<h3 className="font-ui text-sm font-medium">设备互联与配对</h3>
			{unavailable ? <p className="text-xs text-muted-foreground">请在运行学习服务的电脑上打开 Praxis 桌面应用进行配对。</p> : (
				<>
					<SettingsRow label={SWITCH_LABEL} hint="关闭后，已配对设备无法继续发起请求。">
						<Toggle label={SWITCH_LABEL} checked={state?.enabled ?? false} disabled={!state || busy} onChange={toggle} />
					</SettingsRow>
					{state?.enabled && (
						<>
							<p className="text-xs leading-relaxed text-muted-foreground">
								手机可通过同一 Wi-Fi 上的 HTTPS 转发、Tailscale 或 Cloudflare Tunnel 连接。将转发指向本机 {origin} 的 API，在手机上输入转发地址和配对码。
							</p>
							<div className="flex flex-wrap items-center gap-2">
								<Button type="button" size="xs" disabled={busy} onClick={generate}>生成 6 位配对码</Button>
								{codeVisible && (
									<>
										<span className="select-all font-mono text-lg tabular-nums">{code.code}</span>
										<span className="text-xs tabular-nums text-muted-foreground">
											{Math.floor(secondsLeft / 60)}:{String(secondsLeft % 60).padStart(2, "0")} 后过期
										</span>
										<Button type="button" size="xs" variant="outline" onClick={() => void copy(code.code)}>{copied ? "已复制" : "复制配对码"}</Button>
									</>
								)}
								{code && !codeVisible && <span className="text-xs text-muted-foreground">配对码已过期</span>}
							</div>
						</>
					)}
					{state && (
						<div className="space-y-2 border-t border-border pt-3">
							<h4 className="text-xs font-medium">已配对设备</h4>
							{state.devices.length === 0 ? <p className="text-xs text-muted-foreground">还没有已配对的设备。</p> : (
								<ul className="space-y-2">
									{state.devices.map(device => (
										<li key={device.id} className="flex items-center justify-between gap-3">
											<div className="min-w-0 break-words">
												<p className="text-sm">{device.name}</p>
												<p className="text-xs text-muted-foreground">
													{device.platform} · {device.lastUsedAt ? `最近连接 ${timeFormat.format(new Date(device.lastUsedAt))}` : "尚未连接"}
												</p>
											</div>
											{device.revokedAt ? <span className="shrink-0 text-xs text-muted-foreground">已撤销</span> : (
												<Button type="button" size="xs" variant="outline" aria-label={`撤销 ${device.name}`} disabled={busy} onClick={() => revoke(device.id)}>撤销</Button>
											)}
										</li>
									))}
								</ul>
							)}
						</div>
					)}
					{error && <p role="alert" className="text-xs text-error">{error}</p>}
				</>
			)}
		</section>
	);
}
