import { execFile } from "node:child_process";
import { hostname, networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { DEFAULT_REMOTE_ACCESS_PORT } from "../core/settings.ts";
import { readSettings } from "../store/settings.ts";

export interface NetworkAddressInfo {
	hostname: string;
	port: number;
	enabled: boolean;
	lanIps: string[];
	tailscaleIp: string | null;
	tailscaleDns: string | null;
	tailscaleRunning: boolean;
	tailscaleError?: string;
	urls: Array<{
		kind: "public" | "lan" | "tailscale-ip" | "tailscale-dns";
		label: string;
		url: string;
	}>;
}

function isTailscaleIp(ip: string): boolean {
	const parts = ip.split(".").map(Number);
	return parts.length === 4 && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127;
}

function isPrivateLanIp(ip: string): boolean {
	const parts = ip.split(".").map(Number);
	if (parts.length !== 4) return false;
	if (parts[0] === 10) return true;
	if (parts[0] === 192 && parts[1] === 168) return true;
	if (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) return true;
	return false;
}

function isVirtualAdapter(name: string): boolean {
	return /vEthernet|WSL|Hyper-V|VMware|VirtualBox|Loopback|Docker|Tailscale/i.test(name);
}

export function extractInterfaceAddresses(
	interfaces: Record<string, NetworkInterfaceInfo[] | undefined>,
): { lanIps: string[]; tailscaleIp: string | null } {
	const preferred: string[] = [];
	const fallback: string[] = [];
	let tailscaleIp: string | null = null;
	for (const [name, entries] of Object.entries(interfaces)) {
		if (!entries) continue;
		for (const entry of entries) {
			if (entry.internal || entry.family !== "IPv4") continue;
			if (entry.address.startsWith("169.254.")) continue;
			if (isTailscaleIp(entry.address) || /tailscale/i.test(name)) {
				tailscaleIp ??= entry.address;
				continue;
			}
			if (isPrivateLanIp(entry.address)) {
				if (isVirtualAdapter(name)) fallback.push(entry.address);
				else preferred.push(entry.address);
			}
		}
	}
	return {
		lanIps: [...new Set([...preferred, ...fallback])],
		tailscaleIp,
	};
}

export async function inspectTailscaleStatus(): Promise<{ running: boolean; ip: string | null; dns: string | null; error?: string }> {
	return new Promise((resolve) => {
		execFile(
			"tailscale",
			["status", "--json"],
			{ windowsHide: true, timeout: 2_000, maxBuffer: 16 * 1024 * 1024 },
			(error, stdout, stderr) => {
				if (error) {
					resolve({ running: false, ip: null, dns: null, error: stderr.trim() || error.message });
					return;
				}
				try {
					const parsed = JSON.parse(stdout) as {
						BackendState?: string;
						TailscaleIPs?: unknown[];
						Self?: { DNSName?: string; TailscaleIPs?: unknown[] };
					};
					const running = parsed.BackendState === "Running";
					const ips = Array.isArray(parsed.Self?.TailscaleIPs)
						? parsed.Self.TailscaleIPs
						: Array.isArray(parsed.TailscaleIPs)
							? parsed.TailscaleIPs
							: [];
					const ipv4 = ips.find((item): item is string => typeof item === "string" && item.includes(".")) ?? null;
					const rawDns = typeof parsed.Self?.DNSName === "string" ? parsed.Self.DNSName.replace(/\.$/, "") : "";
					resolve({ running, ip: ipv4, dns: rawDns || null });
				} catch (cause) {
					resolve({ running: false, ip: null, dns: null, error: cause instanceof Error ? cause.message : String(cause) });
				}
			},
		);
	});
}

export async function getNetworkAddresses(
	portOverride?: number,
): Promise<NetworkAddressInfo> {
	const settings = readSettings();
	const port = portOverride ?? settings?.remoteAccess?.port ?? DEFAULT_REMOTE_ACCESS_PORT;
	const enabled = settings?.remoteAccess?.enabled === true;
	const { lanIps, tailscaleIp: nicTailscaleIp } = extractInterfaceAddresses(networkInterfaces());
	const tailscale = await inspectTailscaleStatus();
	const tailscaleIp = tailscale.ip ?? nicTailscaleIp;
	const tailscaleDns = tailscale.dns;
	const urls: NetworkAddressInfo["urls"] = [];
	const publicUrl = process.env.LH_REMOTE_PUBLIC_URL?.trim();
	if (publicUrl) {
		urls.push({ kind: "public", label: "公网 HTTPS", url: publicUrl });
	}
	for (const ip of lanIps) {
		urls.push({ kind: "lan", label: `局域网 (${ip})`, url: `http://${ip}:${port}` });
	}
	if (tailscaleIp) {
		urls.push({ kind: "tailscale-ip", label: `Tailscale IP (${tailscaleIp})`, url: `http://${tailscaleIp}:${port}` });
	}
	if (tailscaleDns) {
		urls.push({ kind: "tailscale-dns", label: `Tailscale MagicDNS (${tailscaleDns})`, url: `http://${tailscaleDns}:${port}` });
	}
	return {
		hostname: hostname(),
		port,
		enabled,
		lanIps,
		tailscaleIp,
		tailscaleDns,
		tailscaleRunning: tailscale.running || tailscaleIp !== null,
		...(tailscale.error ? { tailscaleError: tailscale.error } : {}),
		urls,
	};
}
