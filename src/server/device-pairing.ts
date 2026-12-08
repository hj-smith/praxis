import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { dataPath } from "../store/data-path.ts";

type StoredDevice = {
	id: string;
	name: string;
	platform: string;
	tokenHash: string;
	createdAt: string;
	lastUsedAt?: string;
	revokedAt?: string;
};
type StoredState = { enabled: boolean; devices: StoredDevice[] };

export type PairedDevice = Omit<StoredDevice, "tokenHash">;
export type PairingState = { enabled: boolean; devices: PairedDevice[]; activeCodeCount: number };
export type PairingCode = { code: string; expiresAt: string };

const CODE_TTL_MS = 5 * 60_000;
const MAX_CODES = 5;
const EXCHANGE_WINDOW_MS = 60_000;
const MAX_EXCHANGE_FAILURES = 10;
const file = dataPath(PATHS.data, "device-tokens.json");

// Next can load separate copies of the code, status and exchange route bundles.
const processState = globalThis as typeof globalThis & {
	praxisPairingCodes?: { codes: Map<string, number>; failures: number[] };
	praxisDeviceLastUsed?: Map<string, string>;
};
const pending = processState.praxisPairingCodes ??= { codes: new Map(), failures: [] };

function readState(): StoredState {
	try {
		return JSON.parse(readFileSync(/* turbopackIgnore: true */ file, "utf8")) as StoredState;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { enabled: false, devices: [] };
		throw error;
	}
}

function writeState(state: StoredState) {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileAtomicSync(file, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
}

const lastUsed = processState.praxisDeviceLastUsed ??= new Map<string, string>();

function publicDevice({ tokenHash: _hash, ...device }: StoredDevice): PairedDevice {
	return { ...device, lastUsedAt: lastUsed.get(device.id) ?? device.lastUsedAt };
}

function pruneCodes(now: number) {
	for (const [code, expiresAt] of pending.codes) {
		if (expiresAt <= now) pending.codes.delete(code);
	}
}

export class PairingError extends Error {
	constructor(readonly status: number, message: string) {
		super(message);
	}
}

export function pairingEnabled(): boolean {
	return readState().enabled === true;
}

export function getPairingState(): PairingState {
	const state = readState();
	pruneCodes(Date.now());
	return {
		enabled: state.enabled === true,
		devices: state.devices.map(publicDevice),
		activeCodeCount: state.enabled === true ? pending.codes.size : 0,
	};
}

export function setPairingEnabled(enabled: boolean): { enabled: boolean } {
	const state = readState();
	if (state.enabled !== enabled) writeState({ ...state, enabled });
	if (!enabled) {
		pending.codes.clear();
		pending.failures = [];
	}
	return { enabled };
}

export function createPairingCode(): PairingCode {
	if (!pairingEnabled()) throw new PairingError(403, "Device pairing is disabled.");
	const now = Date.now();
	pruneCodes(now);
	let code: string;
	do {
		code = String(randomInt(1_000_000)).padStart(6, "0");
	} while (pending.codes.has(code));
	const oldest = pending.codes.keys().next().value;
	if (pending.codes.size >= MAX_CODES && oldest !== undefined) pending.codes.delete(oldest);
	const expiresAt = now + CODE_TTL_MS;
	pending.codes.set(code, expiresAt);
	return { code, expiresAt: new Date(expiresAt).toISOString() };
}

export function deviceServerInfo() {
	return { serverName: hostname(), protocolVersion: "0.1" } as const;
}

function hashToken(token: string) {
	return createHash("sha256").update(token).digest();
}

export function exchangePairingCode({ code, deviceName, platform }: { code: string; deviceName: string; platform: string }) {
	const state = readState();
	if (state.enabled !== true) throw new PairingError(403, "Device pairing is disabled.");
	const now = Date.now();
	pruneCodes(now);
	// Bound guesses across all clients, without trusting forwarded IP headers.
	pending.failures = pending.failures.filter(time => time > now - EXCHANGE_WINDOW_MS);
	if (pending.failures.length >= MAX_EXCHANGE_FAILURES) throw new PairingError(429, "Too many pairing attempts.");
	if (!pending.codes.has(code)) {
		if (pending.codes.size > 0) pending.failures.push(now);
		throw new PairingError(401, "Invalid or expired pairing code.");
	}
	const token = randomBytes(32).toString("base64url");
	const id = randomUUID();
	state.devices.push({
		id, name: deviceName, platform, tokenHash: hashToken(token).toString("hex"), createdAt: new Date(now).toISOString(),
	});
	// Keep consumption and persistence synchronous so two requests cannot redeem the same code.
	writeState(state);
	pending.codes.delete(code);
	return { deviceId: id, token, ...deviceServerInfo() };
}

export function verifyDeviceToken(token: string): PairedDevice | undefined {
	const state = readState();
	if (state.enabled !== true) return;
	const hash = hashToken(token);
	const device = state.devices.find(candidate =>
		!candidate.revokedAt && timingSafeEqual(hash, Buffer.from(candidate.tokenHash, "hex")),
	);
	if (!device) return;
	lastUsed.set(device.id, new Date().toISOString());
	return publicDevice(device);
}

export function revokeDevice(deviceId: string): PairedDevice | undefined {
	const state = readState();
	const device = state.devices.find(candidate => candidate.id === deviceId);
	if (!device) return;
	if (!device.revokedAt) {
		device.revokedAt = new Date().toISOString();
		writeState(state);
	}
	return publicDevice(device);
}
