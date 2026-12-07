import * as path from "node:path";
import { PATHS } from "../../config.ts";
import { configureCliSessionStore, type CliSessionEntry, type CliSessionProvider, type CliSessionStore } from "../agent/cli-sessions.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { readJsonIfExists } from "../store/read-file.ts";

const MAX_ENTRIES = 500;
const composite = (provider: CliSessionProvider, key: string) => `${provider}\u0000${key}`;

function sessionsFile(): string {
	return path.join(PATHS.data, "cli-sessions.json");
}

function loadEntries(file: string): Map<string, CliSessionEntry> {
	const map = new Map<string, CliSessionEntry>();
	let raw: unknown;
	try { raw = readJsonIfExists(file); }
	catch { return map; }
	if (!raw || typeof raw !== "object" || !Array.isArray((raw as { entries?: unknown }).entries)) return map;
	for (const item of (raw as { entries: unknown[] }).entries) {
		if (!item || typeof item !== "object") continue;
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
			cachedFile = file;
			entries = loadEntries(file);
		}
	};

	const flush = () => {
		const file = filePath();
		const sorted = [...entries.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_ENTRIES);
		if (sorted.length < entries.size) {
			entries = new Map(sorted.map((entry) => [composite(entry.provider, entry.key), entry]));
		}
		try {
			writeFileAtomicSync(file, JSON.stringify({ version: 1, entries: sorted }, null, "\t"), { allowInPlaceFallback: true });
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
