import { randomUUID } from "node:crypto";
import { DEFAULT_REMOTE_ACCESS_PORT, REMOTE_ACCESS_PORT_RANGE } from "../core/settings.ts";
import { readSettings, writeSettings } from "../store/settings.ts";
import { setPairingEnabled } from "./device-pairing.ts";
import { getNetworkAddresses } from "./network-info.ts";

export interface RemoteAccessListenerStatus {
	available: boolean;
	enabled: boolean;
	port: number;
	listening: boolean;
	error: string | null;
}

function sendIpc(payload: Record<string, unknown>): Promise<RemoteAccessListenerStatus | null> {
	if (typeof process.send !== "function") return Promise.resolve(null);
	const id = randomUUID();
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			process.off("message", onMessage);
			resolve(null);
		}, 4_000);
		const onMessage = (message: unknown) => {
			if (!message || typeof message !== "object") return;
			const msg = message as { channel?: string; id?: string; ok?: boolean; value?: RemoteAccessListenerStatus; error?: string };
			if (msg.channel !== "lh:remote-access" || msg.id !== id) return;
			clearTimeout(timer);
			process.off("message", onMessage);
			if (msg.ok && msg.value) {
				resolve({ ...msg.value, available: true });
			} else {
				resolve({
					available: true,
					enabled: false,
					port: DEFAULT_REMOTE_ACCESS_PORT,
					listening: false,
					error: msg.error ?? "Failed to update listener.",
				});
			}
		};
		process.on("message", onMessage);
		process.send!({ channel: "lh:remote-access", id, ...payload });
	});
}

export async function getRemoteAccessView(portOverride?: number) {
	const settings = readSettings();
	const port = portOverride ?? settings?.remoteAccess?.port ?? DEFAULT_REMOTE_ACCESS_PORT;
	const enabled = settings?.remoteAccess?.enabled === true;
	const ipcStatus = await sendIpc({ op: "status" });
	const desktopMode = process.env.LH_DESKTOP_SERVER === "1";
	const fallbackPort = Number(process.env.PORT || port);
	const listener: RemoteAccessListenerStatus = ipcStatus ?? {
		available: desktopMode,
		enabled,
		port: desktopMode ? port : fallbackPort,
		listening: !desktopMode && enabled,
		error: null,
	};
	const network = await getNetworkAddresses(listener.listening ? listener.port : port);
	return { ...network, listener };
}

export async function configureRemoteAccess(options: { enabled: boolean; port?: number }) {
	const settings = readSettings() ?? { version: 1 };
	const requestedPort = options.port ?? settings.remoteAccess?.port ?? DEFAULT_REMOTE_ACCESS_PORT;
	const port = Number.isInteger(requestedPort)
		&& requestedPort >= REMOTE_ACCESS_PORT_RANGE[0]
		&& requestedPort <= REMOTE_ACCESS_PORT_RANGE[1]
		? requestedPort
		: DEFAULT_REMOTE_ACCESS_PORT;

	writeSettings({ ...settings, remoteAccess: { enabled: options.enabled, port } });
	setPairingEnabled(options.enabled);

	const ipcStatus = await sendIpc({ op: "apply", enabled: options.enabled, port });
	const desktopMode = process.env.LH_DESKTOP_SERVER === "1";
	const listener: RemoteAccessListenerStatus = ipcStatus ?? {
		available: desktopMode,
		enabled: options.enabled,
		port,
		listening: !desktopMode && options.enabled,
		error: null,
	};
	const network = await getNetworkAddresses(listener.port);
	return { ...network, listener };
}
