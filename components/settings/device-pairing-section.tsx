"use client";

import { useCallback, useEffect, useState } from "react";
import QRCode from "qrcode";
import { Button } from "@/components/ui/button";
import type { PairedDevice, PairingCode, PairingState } from "@/src/server/device-pairing";
import type { NetworkAddressInfo } from "@/src/server/network-info";
import type { RemoteAccessListenerStatus } from "@/src/server/remote-access-control";
import { SettingsRow, Toggle } from "./controls.tsx";

const API = "/api/device-pair";
const SWITCH_LABEL = "让手机连接这台电脑";
const timeFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });

type NetworkSnapshot = NetworkAddressInfo & { listener: RemoteAccessListenerStatus };
class PairingHttpError extends Error {
	status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}
async function requestPairing<T>(endpoint: string, init?: RequestInit): Promise<T> {
	const response = await fetch(API + endpoint, init);
	if (!response.ok) {
		const raw = await response.text().catch(() => "");
		let message = raw.trim() || `HTTP ${response.status}`;
		if (raw.trim()) {
			try {
				const body = JSON.parse(raw) as { error?: unknown };
				if (typeof body?.error === "string" && body.error.trim()) message = body.error.trim();
			} catch { /* keep raw body */ }
		}
		throw new PairingHttpError(response.status, message);
	}
	return response.json() as Promise<T>;
}

function StepRow({ step, text, image, alt }: { step: string; text: string; image: string; alt: string }) {
	return (
		<div className="space-y-1.5 rounded-sm border border-border/70 bg-background/70 p-2.5">
			<p className="text-xs leading-relaxed text-foreground">
				<span className="mr-1.5 font-mono font-semibold text-primary">{step}</span>
				{text}
			</p>
			<img src={image} alt={alt} className="w-full max-w-[340px] rounded-sm border border-border/60" loading="lazy" />
		</div>
	);
}

export function partitionPairedDevices(devices: readonly PairedDevice[] | undefined): {
	active: PairedDevice[];
	revoked: PairedDevice[];
} {
	const active: PairedDevice[] = [];
	const revoked: PairedDevice[] = [];
	for (const device of devices ?? []) {
		if (device.revokedAt) revoked.push(device);
		else active.push(device);
	}
	return { active, revoked };
}

export function DevicePairingSection() {
	const [state, setState] = useState<PairingState>();
	const [network, setNetwork] = useState<NetworkSnapshot>();
	const [portInput, setPortInput] = useState("3456");
	const [selectedUrl, setSelectedUrl] = useState("");
	const [code, setCode] = useState<PairingCode>();
	const [qrSvg, setQrSvg] = useState("");
	const [qrError, setQrError] = useState("");
	const [qrRetry, setQrRetry] = useState(0);
	const [now, setNow] = useState(0);
	const [busy, setBusy] = useState(false);
	const [copied, setCopied] = useState<"code" | "url" | null>(null);
	const [statusError, setStatusError] = useState("");
	const [networkError, setNetworkError] = useState("");
	const [statusRetry, setStatusRetry] = useState(0);
	const [error, setError] = useState("");
	const [unavailable, setUnavailable] = useState(false);
	const enabled = state?.enabled;
	const secondsLeft = code ? Math.max(0, Math.ceil((Date.parse(code.expiresAt) - now) / 1000)) : 0;
	const codeVisible = !!state?.enabled && !!code && secondsLeft > 0;

	const loadNetwork = useCallback(async (signal?: AbortSignal) => {
		try {
			const snap = await requestPairing<NetworkSnapshot>("/network", { cache: "no-store", signal });
			if (signal?.aborted) return;
			if (!snap || !Array.isArray(snap.urls)) {
				setNetworkError("连接地址响应格式无效。");
				return;
			}
			setNetworkError("");
			setNetwork(snap);
			setPortInput(String(snap.listener?.port || snap.port || 3456));
			setSelectedUrl((prev) => (prev && snap.urls.some((u) => u.url === prev) ? prev : (snap.urls[0]?.url ?? "")));
		} catch (cause) {
			if (signal?.aborted) return;
			setNetworkError(`读取连接地址失败：${cause instanceof Error ? cause.message : String(cause)}`);
		}
	}, []);

	useEffect(() => {
		if (busy || unavailable) return;
		const controller = new AbortController();
		async function refresh() {
			try {
				const status = await requestPairing<PairingState>("/status", { signal: controller.signal });
				if (controller.signal.aborted) return;
				if (!status || !Array.isArray(status.devices)) {
					setStatusError("配对状态响应格式无效。");
					return;
				}
				setStatusError("");
				setState(status);
				if (!status.enabled) setCode(undefined);
				await loadNetwork(controller.signal);
			} catch (cause) {
				if (controller.signal.aborted) return;
				if (cause instanceof PairingHttpError && cause.status === 403) setUnavailable(true);
				else setStatusError(`读取配对状态失败：${cause instanceof Error ? cause.message : String(cause)}`);
			}
		}
		void refresh();
		const interval = enabled ? window.setInterval(refresh, 5000) : undefined;
		return () => {
			controller.abort();
			window.clearInterval(interval);
		};
	}, [busy, enabled, unavailable, loadNetwork, statusRetry]);

	useEffect(() => {
		if (!codeVisible) return;
		const id = window.setInterval(() => setNow(Date.now()), 250);
		return () => window.clearInterval(id);
	}, [codeVisible]);

	useEffect(() => {
		if (!selectedUrl || !codeVisible || !code) {
			setQrSvg("");
			setQrError("");
			return;
		}
		let cancelled = false;
		setQrError("");
		const payload = `praxis://pair?server=${encodeURIComponent(selectedUrl)}&code=${encodeURIComponent(code.code)}`;
		void QRCode.toString(payload, { type: "svg", margin: 1, width: 156 })
			.then((svg) => {
				if (!cancelled) {
					setQrSvg(svg);
					setQrError("");
				}
			})
			.catch((cause) => {
				if (!cancelled) {
					setQrSvg("");
					setQrError(`生成配对二维码失败：${cause instanceof Error ? cause.message : String(cause)}`);
				}
			});
		return () => {
			cancelled = true;
		};
	}, [selectedUrl, codeVisible, code, qrRetry]);

	async function change(action: () => Promise<void>, failure: string) {
		setBusy(true);
		setError("");
		try { await action(); }
		catch (cause) {
			const message = cause instanceof Error ? cause.message : String(cause);
			setError(cause instanceof PairingHttpError && cause.status === 400 ? `${failure}（${message}）` : message || failure);
		}
		finally { setBusy(false); }
	}

	function applyRemoteSwitch(nextEnabled: boolean, portNumber?: number) {
		void change(async () => {
			const parsedPort = portNumber ?? Number(portInput);
			const validPort = Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535
				? parsedPort
				: undefined;
			const reply = await requestPairing<NetworkSnapshot>("/network", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: nextEnabled, ...(validPort ? { port: validPort } : {}) }),
			});
			setNetwork(reply);
			setPortInput(String(reply.listener.port || reply.port));
			setSelectedUrl((prev) => (prev && reply.urls.some((u) => u.url === prev) ? prev : (reply.urls[0]?.url ?? "")));
			setState((prev) => (prev ? { ...prev, enabled: nextEnabled } : { enabled: nextEnabled, devices: [], activeCodeCount: 0 }));
			if (nextEnabled) {
				const next = await requestPairing<PairingCode>("/codes", { method: "POST" });
				setCopied(null);
				setNow(Date.now());
				setCode(next);
			} else {
				setCode(undefined);
			}
		}, "更新手机连接开关失败，请检查端口号（1024–65535）并重试。");
	}

	function generate() {
		void change(async () => {
			const next = await requestPairing<PairingCode>("/codes", { method: "POST" });
			setCopied(null);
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

	async function copyText(kind: "code" | "url", value: string) {
		setError("");
		try {
			await navigator.clipboard.writeText(value);
			setCopied(kind);
		} catch (cause) {
			setError(`复制失败：${cause instanceof Error ? cause.message : String(cause)}（可以选中文本手动复制）`);
		}
	}

	const listener = network?.listener;
	const activePort = listener?.port ?? network?.port ?? 3456;

	return (
		<section className="space-y-3 rounded-md border border-border px-4 py-3" data-testid="device-pairing-section">
			<h3 className="font-ui text-sm font-medium">{SWITCH_LABEL}</h3>
			{unavailable ? <p className="text-xs text-muted-foreground">请在运行学习服务的电脑上打开 Praxis 桌面应用进行配对。</p> : (
				<>
					<SettingsRow
						label={SWITCH_LABEL}
						hint={
							listener?.available === false
								? "开启后可以生成配对码，供手机 App 连接。"
								: listener?.listening
								? `已开启：服务正在局域网与 Tailscale 网卡（0.0.0.0:${activePort}）监听；关闭即恢复仅监听本机。`
								: "打开后允许手机在同一 Wi-Fi、Tailscale 或自建隧道下安全配对连接；关闭后立刻恢复仅监听本机 127.0.0.1。"
						}
					>
						<Toggle
							label={SWITCH_LABEL}
							checked={state?.enabled ?? false}
							disabled={!state || busy}
							onChange={(next) => applyRemoteSwitch(next)}
						/>
					</SettingsRow>

					{statusError && (
						<div role="alert" data-testid="pairing-status-error" className="flex flex-wrap items-center justify-between gap-2 text-xs text-error">
							<span className="min-w-0 break-words">{statusError}</span>
							<Button type="button" size="xs" variant="outline" onClick={() => setStatusRetry((n) => n + 1)}>重试状态</Button>
						</div>
					)}

					{listener?.error && (
						<p role="alert" className="text-xs text-error">
							端口 {activePort} 监听失败：{listener.error}（可改换其他端口号再试）
						</p>
					)}

					{state?.enabled && (
						<div className="space-y-3 rounded-md bg-muted/30 p-3">
							{listener?.available !== false && <div className="flex flex-wrap items-center gap-2 text-xs">
								<label className="flex items-center gap-1.5">
									<span className="text-muted-foreground">固定端口：</span>
									<input
										type="number"
										min={1024}
										max={65535}
										aria-label="手机连接端口"
										data-testid="remote-port-input"
										value={portInput}
										disabled={busy}
										onChange={(e) => setPortInput(e.target.value)}
										className="h-7 w-24 rounded-sm border border-border bg-background px-2 font-mono text-xs"
									/>
								</label>
								<Button type="button" size="xs" variant="outline" disabled={busy} data-testid="remote-port-apply" onClick={() => applyRemoteSwitch(true, Number(portInput))}>
									应用端口
								</Button>
								<Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => void loadNetwork()}>
									刷新网卡地址
								</Button>
							</div>}

							<div className="space-y-1.5">
								<p className="text-xs font-medium text-foreground">可用连接地址（点击选择要生成二维码的地址）</p>
								{networkError && (
									<div role="alert" data-testid="pairing-network-error" className="flex flex-wrap items-center justify-between gap-2 text-xs text-error">
										<span className="min-w-0 break-words">{networkError}</span>
										<Button type="button" size="xs" variant="outline" onClick={() => void loadNetwork()}>重试地址</Button>
									</div>
								)}
								{network?.tailscaleError && <p role="alert" className="break-words text-xs text-destructive">Tailscale · {network.tailscaleError}</p>}
								{network?.urls?.length ? (
									<div className="flex flex-col gap-1.5">
										{network.urls.map((item) => (
											<div key={item.url} className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-border/70 bg-background px-2.5 py-1.5 text-xs">
												<label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
													<input
														type="radio"
														name="praxis-remote-url"
														checked={selectedUrl === item.url}
														onChange={() => setSelectedUrl(item.url)}
													/>
													<span className="text-muted-foreground">{item.label}</span>
													<code className="truncate font-mono text-foreground">{item.url}</code>
												</label>
												<Button type="button" size="xs" variant="outline" onClick={() => void copyText("url", item.url)}>
													{copied === "url" && selectedUrl === item.url ? "已复制" : "复制地址"}
												</Button>
											</div>
										))}
									</div>
								) : (
									<p className="text-xs text-muted-foreground">未检测到局域网或 Tailscale IPv4 地址，请检查网络连接后点「刷新网卡地址」。</p>
								)}
							</div>

							<div className="flex flex-wrap items-center gap-4 rounded-sm border border-border/70 bg-background p-3">
								<div className="min-w-0 flex-1 space-y-2">
									<div className="flex flex-wrap items-center gap-2">
										<Button type="button" size="xs" disabled={busy} data-testid="generate-pairing-code" onClick={generate}>
											生成 6 位配对码
										</Button>
										{codeVisible && (
											<>
												<span data-testid="pairing-code-value" className="select-all font-mono text-xl font-bold tracking-wider tabular-nums text-primary">
													{code.code}
												</span>
												<span className="text-xs tabular-nums text-muted-foreground">
													{Math.floor(secondsLeft / 60)}:{String(secondsLeft % 60).padStart(2, "0")} 后过期
												</span>
												<Button type="button" size="xs" variant="outline" onClick={() => void copyText("code", code.code)}>
													{copied === "code" ? "已复制" : "复制配对码"}
												</Button>
											</>
										)}
										{code && !codeVisible && <span className="text-xs text-muted-foreground">配对码已过期，请重新生成</span>}
									</div>
									<p className="text-xs leading-relaxed text-muted-foreground">
										在手机 App「设置 → 电脑地址与配对配置」中扫码，或手动填入上方连接地址与 6 位配对码点「配对」。
									</p>
								</div>
								{qrError ? (
									<div role="alert" data-testid="pairing-qr-error" className="max-w-52 space-y-1 text-xs text-error">
										<p className="break-words">{qrError}</p>
										<Button type="button" size="xs" variant="outline" onClick={() => setQrRetry((n) => n + 1)}>重试二维码</Button>
									</div>
								) : qrSvg && (
									<div className="shrink-0 space-y-1 text-center" data-testid="pairing-qr-code">
										<div className="inline-block rounded-sm border border-border bg-white p-1.5" dangerouslySetInnerHTML={{ __html: qrSvg }} />
										<p className="text-[10px] text-muted-foreground">地址 + 配对码二维码</p>
									</div>
								)}
							</div>
						</div>
					)}

					<div className="space-y-2 pt-1">
						<h4 className="text-xs font-medium text-foreground">分步连接指导（按你的网络环境展开查看）</h4>

						<details className="rounded-md border border-border bg-muted/20 p-3 text-xs" data-testid="guide-card-wifi">
							<summary className="cursor-pointer font-medium text-foreground">
								情况一：同一 Wi-Fi 下直连（家里 / 办公室同一个路由器）
							</summary>
							<div className="mt-2.5 space-y-2.5">
								<p className="text-muted-foreground">
									<strong>适合场景：</strong>电脑和手机连在同一个 Wi-Fi 或同一局域网。<strong>准备：</strong>电脑保持开机运行 Praxis，手机装好 Praxis App。
								</p>
								<div className="grid gap-2 sm:grid-cols-2">
									<StepRow step="第 1 步" text="在电脑端本页打开「让手机连接这台电脑」开关，确认固定端口（默认 3456）。" image="/guide/remote/wifi-step1-switch.svg" alt="第1步 打开开关" />
									<StepRow step="第 2 步" text="如果弹出 Windows 安全中心防火墙提示，勾选「专用网络」并点击「允许访问」。" image="/guide/remote/wifi-step2-firewall.svg" alt="第2步 防火墙放行" />
									<StepRow step="第 3 步" text="在上方看到局域网地址（如 http://192.168.x.x:3456）、6 位配对码与二维码。" image="/guide/remote/wifi-step3-qr.svg" alt="第3步 查看地址和配对码" />
									<StepRow step="第 4 步" text="打开手机 App → 设置 → 电脑地址与配对配置，扫码或手动输入地址与 6 位配对码，点「配对」。" image="/guide/remote/wifi-step4-mobile.svg" alt="第4步 手机端配对" />
								</div>
								<StepRow step="第 5 步" text="确认连上：手机顶部显示「电脑已连接」，切回今天或知识图谱即可同步课程。" image="/guide/remote/wifi-step5-connected.svg" alt="第5步 确认连接成功" />
								<p className="rounded-sm bg-background/80 p-2 text-muted-foreground">
									<strong>连不上先查什么：</strong>① 手机和电脑是否连在同一个 Wi-Fi（不要一个连访客 Wi-Fi 或手机用 5G）；② Windows 防火墙是否放行了 Praxis（可尝试改换端口再允许）；③ 路由器是否开启了「AP 隔离」。
								</p>
							</div>
						</details>

						<details className="rounded-md border border-border bg-muted/20 p-3 text-xs" data-testid="guide-card-tailscale">
							<summary className="cursor-pointer font-medium text-foreground">
								情况二：不在同一 Wi-Fi，用 Tailscale 异地直连（出门用 5G 也能连）
							</summary>
							<div className="mt-2.5 space-y-2.5">
								<p className="text-muted-foreground">
									<strong>适合场景：</strong>人在外面用手机 4G/5G 或其他网络，安全加密连回家里/办公室电脑，不需要公网 IP 或买域名。<strong>准备：</strong>电脑与手机分别安装 Tailscale（
									<a href="https://tailscale.com/download" target="_blank" rel="noreferrer" className="text-foreground underline underline-offset-2">
										官网下载 tailscale.com/download ↗
									</a>
									）。
								</p>
								<div className="grid gap-2 sm:grid-cols-2">
									<StepRow step="第 1 步" text="在电脑安装并登录 Tailscale，确认状态为已连接（Connected）。" image="/guide/remote/ts-step1-pc.svg" alt="第1步 电脑装Tailscale" />
									<StepRow step="第 2 步" text="在手机安装 Tailscale，登录同一个账号并打开开关，确认两边都能看到彼此设备。" image="/guide/remote/ts-step2-phone.svg" alt="第2步 手机装Tailscale" />
									<StepRow step="第 3 步" text="回到本页点「刷新网卡地址」，选择 Tailscale IP（100.x）或 MagicDNS 名对应的地址，在手机 App 里扫码或手填配对。" image="/guide/remote/ts-step3-addr.svg" alt="第3步 选Tailscale地址" />
								</div>
								<p className="rounded-sm bg-background/80 p-2 text-muted-foreground">
									<strong>确认与排障：</strong>手机顶部显示「电脑已连接」即成。连不上先查：① 电脑和手机 Tailscale 是否登录了<strong>同一个账号</strong>且均为已连接；② 电脑本页「让手机连接这台电脑」是否已打开；③ 尝试改用 100.x IP 地址而非 MagicDNS 名。
								</p>
							</div>
						</details>

						<details className="rounded-md border border-border bg-muted/20 p-3 text-xs" data-testid="guide-card-public">
							<summary className="cursor-pointer font-medium text-foreground">
								情况三：使用公网 HTTPS 连接
							</summary>
							<div className="mt-2.5 space-y-2.5">
								<p className="text-muted-foreground">
									手机可直接通过 HTTPS 连接。已配置公网入口时，在上方选择「公网 HTTPS」，生成 6 位配对码，再用手机 App 扫码。自己搭建入口时，可用下方任一隧道方案。
								</p>
								<div className="grid gap-2 sm:grid-cols-2">
									<StepRow
										step="方式 A：Tailscale Funnel"
										text={`电脑已装 Tailscale 时，在终端运行 tailscale funnel --bg ${activePort}（或界面开启 Funnel），把得到的 https://你的主机名.ts.net 填入手机「电脑服务地址」+ 配对码即可。优点：不用买域名、自带 HTTPS 证书；缺点：需保留电脑端 Tailscale 运行。`}
										image="/guide/remote/pub-funnel.svg"
										alt="方式A Tailscale Funnel"
									/>
									<StepRow
										step="方式 B：Cloudflare Tunnel"
										text={`需要自己的域名和 Cloudflare 账号：安装 cloudflared，创建隧道（cloudflared tunnel create praxis），将子域名（如 praxis.你的域名）指向 http://127.0.0.1:${activePort} 后启动隧道。优点：用自己的域名、稳定可自定义访问策略；缺点：需要域名和初次命令行配置。`}
										image="/guide/remote/pub-cloudflare.svg"
										alt="方式B Cloudflare Tunnel"
									/>
								</div>
								<p className="rounded-sm bg-background/80 p-2 text-muted-foreground">
									<strong>连不上先查什么：</strong>确认电脑端开关已开启，再检查公网入口是否指向这台电脑。自建隧道还需核对目标端口（{activePort}）。
								</p>
							</div>
						</details>
					</div>

					{state && (() => {
						const { active, revoked } = partitionPairedDevices(state.devices);
						return (
							<div className="space-y-2 border-t border-border pt-3">
								<h4 className="text-xs font-medium">已配对设备</h4>
								{active.length === 0 ? (
									<p className="text-xs text-muted-foreground">当前没有生效中的已配对设备。</p>
								) : (
									<ul className="space-y-2" data-testid="active-paired-devices">
										{active.map(device => (
											<li key={device.id} className="flex items-center justify-between gap-3">
												<div className="min-w-0 break-words">
													<p className="text-sm">{device.name}</p>
													<p className="text-xs text-muted-foreground">
														{device.platform === "browser" ? "浏览器" : device.platform} · {device.lastUsedAt ? `最近连接 ${timeFormat.format(new Date(device.lastUsedAt))}` : "尚未连接"}
													</p>
												</div>
												<Button type="button" size="xs" variant="outline" aria-label={`撤销 ${device.name}`} disabled={busy} onClick={() => revoke(device.id)}>撤销</Button>
											</li>
										))}
									</ul>
								)}
								{revoked.length > 0 && (
									<details data-testid="revoked-devices-details" className="rounded-md border border-border/70 bg-muted/20 px-3 py-2 text-xs">
										<summary className="cursor-pointer select-none text-muted-foreground hover:text-foreground">
											历史已撤销设备（{revoked.length}）
										</summary>
										<ul className="mt-2 space-y-2 border-t border-border/60 pt-2">
											{revoked.map(device => (
												<li key={device.id} className="flex items-center justify-between gap-3 opacity-75">
													<div className="min-w-0 break-words">
														<p className="text-sm">{device.name}</p>
														<p className="text-xs text-muted-foreground">
															{device.platform === "browser" ? "浏览器" : device.platform} · {device.lastUsedAt ? `最近连接 ${timeFormat.format(new Date(device.lastUsedAt))}` : "尚未连接"}
														</p>
													</div>
													<span className="shrink-0 text-xs text-muted-foreground">已撤销</span>
												</li>
											))}
										</ul>
									</details>
								)}
							</div>
						);
					})()}
					{error && <p role="alert" className="text-xs text-error">{error}</p>}
				</>
			)}
		</section>
	);
}
