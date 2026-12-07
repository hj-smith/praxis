import { createHash } from "node:crypto";
import type { Message, Tool } from "@earendil-works/pi-ai";

export type CliSessionProvider = "antigravity" | "claude-code";

export interface CliSessionEntry {
	provider: CliSessionProvider;
	key: string;
	cliSessionId: string;
	model: string;
	configHash: string;
	messageHashes: string[];
	updatedAt: number;
}

export interface CliSessionStore {
	get(provider: CliSessionProvider, key: string): CliSessionEntry | undefined;
	set(entry: CliSessionEntry): void;
	delete(provider: CliSessionProvider, key: string): void;
}

export interface CliSessionMatch {
	cliSessionId: string;
	syncedCount: number;
}

function shortHash(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 22);
}

/** Normalize one model-visible message for stable cross-turn prefix matching.
 *  Strips ids, timestamps, usage, thinking blocks, and app-only metadata so
 *  in-memory assistant messages and reloaded disk messages hash identically. */
function normalizeMessage(message: Message): unknown | null {
	switch (message.role) {
		case "system":
			return null;
		case "user":
			return { role: "user", content: message.content };
		case "assistant":
			return {
				role: "assistant",
				content: message.content.flatMap((block): unknown[] => {
					if (block.type === "text") return [{ type: "text", text: block.text }];
					if (block.type === "toolCall") return [{ type: "toolCall", id: block.id, name: block.name, arguments: block.arguments }];
					return [];
				}),
			};
		case "toolResult":
			return {
				role: "toolResult",
				toolCallId: message.toolCallId,
				toolName: message.toolName,
				content: message.content,
				isError: message.isError,
			};
	}
}

/** Per-message hashes of every non-system message in order. */
export function hashConversationMessages(messages: readonly Message[]): string[] {
	const out: string[] = [];
	for (const message of messages) {
		const normalized = normalizeMessage(message);
		if (normalized !== null) out.push(shortHash(normalized));
	}
	return out;
}

/** Fingerprint of the fixed CLI session configuration (model, system prompt, tools). */
export function hashCliConfig(input: { model: string; systemPrompt: string; tools: readonly Tool[]; extra?: unknown }): string {
	const tools = input.tools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
	}));
	return shortHash({ model: input.model, systemPrompt: input.systemPrompt, tools, extra: input.extra ?? null });
}

export function createMemoryCliSessionStore(): CliSessionStore {
	const entries = new Map<string, CliSessionEntry>();
	const composite = (provider: CliSessionProvider, key: string) => `${provider}\u0000${key}`;
	return {
		get: (provider, key) => entries.get(composite(provider, key)),
		set: (entry) => { entries.set(composite(entry.provider, entry.key), entry); },
		delete: (provider, key) => { entries.delete(composite(provider, key)); },
	};
}

const STORE_KEY = Symbol.for("lh.cli-session-store");
const storeGlobal = globalThis as typeof globalThis & { [STORE_KEY]?: CliSessionStore };

export function configureCliSessionStore(store: CliSessionStore): void {
	storeGlobal[STORE_KEY] = store;
}

export function getCliSessionStore(): CliSessionStore {
	return (storeGlobal[STORE_KEY] ??= createMemoryCliSessionStore());
}

/** Check whether an existing CLI session can continue incrementally from `messageHashes`. */
export function matchCliSession(
	store: CliSessionStore,
	provider: CliSessionProvider,
	key: string | undefined,
	model: string,
	configHash: string,
	messageHashes: readonly string[],
): CliSessionMatch | null {
	if (!key) return null;
	const entry = store.get(provider, key);
	if (!entry) return null;
	if (entry.model !== model || entry.configHash !== configHash) return null;
	if (entry.messageHashes.length === 0 || messageHashes.length <= entry.messageHashes.length) return null;
	for (let i = 0; i < entry.messageHashes.length; i++) {
		if (entry.messageHashes[i] !== messageHashes[i]) return null;
	}
	return { cliSessionId: entry.cliSessionId, syncedCount: entry.messageHashes.length };
}

/** Quick check for callers (e.g. compaction gate) on whether a CLI session will resume incrementally. */
export function canResumeCliSession(input: {
	provider: CliSessionProvider;
	key: string | undefined;
	model: string;
	systemPrompt: string;
	tools: readonly Tool[];
	messages: readonly Message[];
	extra?: unknown;
	store?: CliSessionStore;
}): boolean {
	if (!input.key) return false;
	const store = input.store ?? getCliSessionStore();
	const configHash = hashCliConfig({ model: input.model, systemPrompt: input.systemPrompt, tools: input.tools, extra: input.extra });
	const hashes = hashConversationMessages(input.messages);
	return matchCliSession(store, input.provider, input.key, input.model, configHash, hashes) !== null;
}
