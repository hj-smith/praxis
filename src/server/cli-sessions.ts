import * as path from "node:path";
import { PATHS } from "../../config.ts";
import { configureCliSessionStore, type CliSessionEntry, type CliSessionProvider, type CliSessionStore } from "../agent/cli-sessions.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { readJsonIfExists, StoreFileError } from "../store/read-file.ts";

const composite = (provider: CliSessionProvider, key: string) => `${provider}\u0000${key}`;

function sessionsFile(): string {
	return path.join(PATHS.data, "cli-sessions.json");
}

function loadEntries(file: string): Map<string, CliSessionEntry> {
	const map = new Map<string, CliSessionEntry>();
	const raw: unknown = readJsonIfExists(file);
	if (raw === undefined) return map;
	if (!raw || typeof raw !== "object" || !Array.isArray((raw as { entries?: unknown }).entries)) {
		throw new StoreFileError(file, "Invalid CLI session index");
	}
	for (const item of (raw as { entries: unknown[] }).entries) {
		if (!item || typeof item !== "object") throw new StoreFileError(file, "Invalid CLI session entry");
		const entry = item as Partial<CliSessionEntry>;
		if (
			(entry.provider === "antigravity" || entry.provider === "claude-code")
			&& typeof entry.key === "string" && entry.key
			&& typeof entry.cliSessionId === "string" && entry.cliSessionId
			&& typeof entry.model === "string"
			&& typeof entry.configHash === "string"
			&& Array.isArray(entry.messageHashes) && entry.messageHashes.every((h) => typeof h === "string")
		) {
			map.set(composite(entry.provider, entry.key), {
				provider: entry.provider,
				key: entry.key,
				cliSessionId: entry.cliSessionId,
				model: entry.model,
				configHash: entry.configHash,
				messageHashes: entry.messageHashes,
				updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : Date.now(),
			});
		} else {
			throw new StoreFileError(file, "Invalid CLI session entry");
		}
	}
	return map;
}

export function createFileCliSessionStore(filePath: () => string = sessionsFile): CliSessionStore {
	let cachedFile = "";
	let entries = new Map<string, CliSessionEntry>();

	const ensureLoaded = () => {
		const file = filePath();
		if (file !== cachedFile) {
			entries = loadEntries(file);
			cachedFile = file;
		}
	};

	const flush = () => {
		const file = filePath();
		try {
			writeFileAtomicSync(file, JSON.stringify({ version: 1, entries: [...entries.values()] }, null, "\t"), { allowInPlaceFallback: true });
		} catch (error) {
			console.error("[cli-sessions] persist failed:", error instanceof Error ? error.message : error);
		}
	};

	return {
		get(provider, key) {
			ensureLoaded();
			return entries.get(composite(provider, key));
		},
		set(entry) {
			ensureLoaded();
			entries.set(composite(entry.provider, entry.key), entry);
			flush();
		},
		delete(provider, key) {
			ensureLoaded();
			if (entries.delete(composite(provider, key))) flush();
		},
	};
}

export function installCliSessionStore(): void {
	configureCliSessionStore(createFileCliSessionStore());
}
