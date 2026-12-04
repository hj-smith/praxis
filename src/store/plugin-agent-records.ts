import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomicSync } from "./atomic-write.ts";
import { types } from "node:util";
import type { PluginAgentRecord } from "../core/plugin-agents.ts";
import type { PluginAgentRecordStore } from "../core/ports.ts";
import type { PluginTaskRecord } from "../core/plugin-workers.ts";

/** Serialize once. An undefined field means "absent" and is simply omitted;
 * values JSON would silently change (functions, NaN, Map/Set) are reported. */
export function stringifyPluginRecord(record: PluginAgentRecord | PluginTaskRecord): string {
	return JSON.stringify(record, function (key, value) {
		if (value === undefined) return undefined;
		if (typeof value === "function" || typeof value === "symbol" || (typeof value === "number" && !Number.isFinite(value))) {
			const type = typeof value === "number" ? String(value) : typeof value;
			throw new TypeError(`Cannot store ${type} in plugin record field ${JSON.stringify(key)}`);
		}
		if (value !== null && typeof value === "object" &&
			(types.isMap(value) || types.isSet(value) || types.isWeakMap(value) || types.isWeakSet(value))) {
			throw new TypeError(`Cannot store a Map or Set in plugin record field ${JSON.stringify(key)}`);
		}
		return value;
	}, "\t");
}

function safeId(id: string): void {
	if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid plugin agent identifier");
}
function validate(value: unknown, id: string): PluginAgentRecord {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid plugin agent record: " + id);
	const r = {
		version: 1, id, definitionId: "", messages: [], pending: [], acceptedInputs: [], status: "idle",
		createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
		...value,
	} as PluginAgentRecord;
	if (!r || !Number.isInteger(r.version) || r.version < 1 || r.id !== id || typeof r.definitionId !== "string"
		|| !Array.isArray(r.messages) || !Array.isArray(r.pending) || !Array.isArray(r.acceptedInputs)
		|| typeof r.createdAt !== "string" || typeof r.updatedAt !== "string"
		|| !["idle", "running", "waiting", "error", "interrupted"].includes(r.status)
		|| r.acceptedInputs.some((i) => typeof i !== "string")
		|| r.pending.some((p) => !p || typeof p.toolCallId !== "string" || typeof p.toolName !== "string")
		|| r.messages.some((m) => !m || !["user", "assistant", "toolResult", "system"].includes(m.role))) {
		throw new Error(`Invalid plugin agent record: ${id}`);
	}
	safeId(r.definitionId);
	return r;
}

/** One JSON file per plugin-local session (normally <plugin data>/agents).
 * Atomic replacement and fsync before rename: observers are notified by the
 * service only after this synchronous write returns. No global learner paths,
 * chat store imports, silent read failures, or process-wide singleton state.
 * The host must share one service for this directory; this is not an interprocess
 * lock or a multi-process database. */
export function createPluginAgentRecordStore(directory: string): PluginAgentRecordStore {
	// Plugin data directories are runtime inputs, never deployment assets.
	const root = path.resolve(/* turbopackIgnore: true */ directory);
	fs.mkdirSync(root, { recursive: true });
	const filename = (id: string) => { safeId(id); return path.join(/* turbopackIgnore: true */ root, `${id}.json`); };
	const get = (id: string): PluginAgentRecord | null => {
		const file = filename(id);
		let text: string;
		try { text = fs.readFileSync(/* turbopackIgnore: true */ file, "utf8"); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
		try { return validate(JSON.parse(text), id); }
		catch (error) { throw new Error(`Unable to read plugin agent record ${id}`, { cause: error }); }
	};
	return {
		get,
		list() {
			return fs.readdirSync(/* turbopackIgnore: true */ root).filter(name => name.endsWith(".json")).sort().flatMap(name => {
				try {
					const record = get(name.slice(0, -5));
					return record ? [record] : [];
				} catch (error) {
					console.warn("[plugin agent] Unable to read " + name, error);
					return [];
				}
			});
		},
		save(record) {
			const file = filename(record.id);
			const body = `${stringifyPluginRecord(record)}\n`;
			writeFileAtomicSync(file, body, { mode: 0o600 });
		},
	};
}
