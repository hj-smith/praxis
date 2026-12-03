import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PATHS } from "../../config.ts";
import { comparisonPath, isWithin, resolvePolicy } from "../agent/tools/file-access.ts";
import { resolveSourcePath } from "../agent/tools/fs-shared.ts";
import type { ChatRecord, GraphNode, NotesSource } from "../core/contracts.ts";
import { filePathLabel } from "../core/file-paths.ts";
import { computeElevations, memoryBand } from "../core/graph-terrain.ts";
import { getGraph } from "../core/graph.ts";
import { sessionFilePaths } from "../core/session-files.ts";
import { listChatsWithRecords } from "../store/chats.ts";
import { fileAccessPolicy } from "./file-access.ts";
import { reviewView } from "./review.ts";
import { stores } from "./stores.ts";

// One opening batch keeps the graph marker and its chain descriptions short.
const SOURCE_BATCH = 24;
const RECENT_COUNT = 3;
const PREREQUISITE_COUNT = 5;
const pick = ({ id, name, statement }: GraphNode) => ({ id, name, statement });

export function nodeLesson(id: string, teach: boolean) {
	const { nodes, chains } = getGraph(stores.graphStore);
	const target = nodes.find((node) => node.id === id);
	if (!target) return null;
	if (!teach) return { propositions: [pick(target)] };
	const now = Date.now();
	const memory = new Map(reviewView(now).scheduled.map((item) => [item.id, memoryBand(item, now)]));
	const premises = new Set(chains.filter((chain) => chain.conclusion === id).flatMap((chain) => chain.premises));
	const prerequisites = nodes.filter((node) => node.id !== id && premises.has(node.id) &&
		memory.has(node.id) && memory.get(node.id) !== "stable" && memory.get(node.id) !== "unpracticed");
	return { propositions: [target, ...prerequisites.slice(0, PREREQUISITE_COUNT)].map(pick) };
}

function sourceAttachment(filePath: string): string | undefined {
	// A browser import can retain just a relative name. Never resolve it
	// against the server's working directory and attach an unrelated file.
	if (!path.isAbsolute(filePath) && !filePath.startsWith("~/")) return undefined;
	try {
		const fullPath = resolveSourcePath(filePath, resolvePolicy(fileAccessPolicy()));
		return statSync(fullPath).isFile() ? fullPath : undefined;
	} catch {
		return undefined;
	}
}

function uploadGroup(filePath: string): string | undefined {
	const root = path.join(PATHS.data, "attachments");
	if (!path.isAbsolute(filePath) || !isWithin(filePath, root, process.platform === "win32")) return undefined;
	return comparisonPath(filePath).replace(/ \(\d+\)(\.[^./\\]+)?$/, "$1");
}

function storedPathKey(filePath: string): string | undefined {
	const absolute = filePath.startsWith("~/") ? path.join(os.homedir(), filePath.slice(2)) : filePath;
	if (!path.isAbsolute(absolute)) return undefined;
	const key = comparisonPath(absolute);
	return process.platform === "win32" ? key.toLowerCase() : key;
}

function matchingSession(sources: readonly NotesSource[], chats: readonly ChatRecord[]) {
	const active = chats.filter((chat) => !chat.trashedAt && chat.messages.some((message) => message.role === "user"));
	const entries = active.map((chat) => ({
		chat,
		paths: sessionFilePaths(chat.messages),
		seededIds: new Set(chat.messages.flatMap((message) => {
			if (message.role !== "custom" || message.customType !== "graph-context") return [];
			const id = (message.details as { lessonSourceId?: unknown } | undefined)?.lessonSourceId;
			return typeof id === "string" ? [id] : [];
		})),
	}));
	const digests = new Map<string, string | undefined>();
	const digest = (filePath: string) => {
		if (!digests.has(filePath)) {
			const canonical = sourceAttachment(filePath);
			let value: string | undefined;
			try { if (canonical) value = createHash("sha256").update(readFileSync(canonical)).digest("hex"); }
			catch { /* A removed attachment can still match by its recorded path. */ }
			digests.set(filePath, value);
		}
		return digests.get(filePath);
	};
	return new Map(sources.flatMap((source) => {
		const key = storedPathKey(source.filePath);
		const group = uploadGroup(source.filePath);
		const entry = entries.find(({ paths, seededIds }) => seededIds.has(source.id) || paths.some((filePath) => {
			if (key !== undefined && storedPathKey(filePath) === key) return true;
			if (!group || uploadGroup(filePath) !== group) return false;
			// Upload collisions get "(2)", "(3)", etc. Compare bytes to
			// distinguish versions with the same original name.
			const sourceHash = digest(source.filePath);
			return sourceHash !== undefined && sourceHash === digest(filePath);
		}));
		return entry ? [[source.id, entry.chat.id] as const] : [];
	}));
}

export function graphSourceLesson(id: string) {
	const source = stores.graphStore.readSources().find((item) => item.id === id);
	if (!source) return null;
	const { nodes, chains } = getGraph(stores.graphStore);
	const matching = nodes.filter((node) => node.provenance.some((point) => point.chatId === id));
	if (matching.length === 0) return null;
	const elevations = computeElevations(nodes, chains);
	matching.sort((a, b) => (elevations.get(a.id)?.level ?? 0) - (elevations.get(b.id)?.level ?? 0) ||
		a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
	return {
		id,
		name: filePathLabel(source.filePath),
		total: matching.length,
		propositions: matching.slice(0, SOURCE_BATCH).map(pick),
		attachment: sourceAttachment(source.filePath),
		previousSessionId: matchingSession([source], listChatsWithRecords().chats).get(id),
	};
}

export function recentGraphSources() {
	const sourcesWithNodes = new Set(getGraph(stores.graphStore).nodes.flatMap((node) =>
		node.provenance.map(({ chatId }) => chatId)));
	const sources = stores.graphStore.readSources().filter(({ id }) => sourcesWithNodes.has(id))
		.sort((a, b) => b.importedAt.localeCompare(a.importedAt) || a.id.localeCompare(b.id));
	if (!sources.length) return [];
	const started = matchingSession(sources, listChatsWithRecords().chats);
	return sources.filter(({ id }) => !started.has(id)).slice(0, RECENT_COUNT)
		.map(({ id, filePath }) => ({ id, name: filePathLabel(filePath) }));
}
