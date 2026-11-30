import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { learningCardSchema, type LearningCard } from "../core/learning-card.ts";
import { readJsonIfExists, StoreFileError } from "./read-file.ts";

export function createLearningCardStore(dataDir: string) {
	const root = path.resolve(dataDir);
	function file(name: string) {
		mkdirSync(root, { recursive: true });
		const realRoot = realpathSync(root);
		let current = root;
		for (const part of ["capture", "cards", name]) {
			current = path.join(current, part);
			if (existsSync(current)) { const relative = path.relative(realRoot, realpathSync(current)); if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Card path escapes data directory"); }
			if (part !== name) mkdirSync(current, { recursive: true });
		}
		return current;
	}
	const name = (id: string, version: string) => {
		if (!/^[a-f0-9]{64}$/.test(version) || !id || id.length > 256) throw new Error("Invalid card identity");
		return `${encodeURIComponent(id).replace(/\./g, "%2E")}.${version}.json`;
	};
	function write(filename: string, value: unknown, fence: () => void) {
		fence(); const target = file(filename), temporary = file(`${randomUUID()}.tmp`);
		writeFileSync(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 }); fence(); renameSync(temporary, target);
	}
	return {
		lockPath: () => file("research.lock"),
		read(id: string, version: string): LearningCard | undefined {
			const target = file(name(id, version));
			const raw = readJsonIfExists(target);
			if (raw === undefined) return undefined;
			const parsed = learningCardSchema.safeParse(raw);
			if (!parsed.success || parsed.data.cluster_id !== id || parsed.data.cluster_version !== version) {
				throw new StoreFileError(target, "内容格式不对");
			}
			return parsed.data;
		},
		write(card: LearningCard, fence: () => void) { write(name(card.cluster_id, card.cluster_version), learningCardSchema.parse(card), fence); },
		writeIndex(cards: LearningCard[], fence: () => void) {
			const index: Record<string, Array<{ cluster_id: string; cluster_version: string }>> = Object.create(null);
			for (const card of cards) for (const node of card.linked_node_ids) (index[node] ??= []).push({ cluster_id: card.cluster_id, cluster_version: card.cluster_version });
			write("node-index.json", index, fence);
		},
		reserve(limit: number, fence: () => void, now: number) {
			fence(); const target = file("usage.json"), day = new Date(now).toISOString().slice(0, 10);
			const previous = existsSync(target) ? JSON.parse(readFileSync(target, "utf8")) as { day: string; calls: number } : undefined;
			const calls = previous?.day === day ? previous.calls : 0;
			if (!Number.isSafeInteger(calls) || calls < 0) throw new Error("Invalid research budget");
			if (calls >= limit) return false;
			write("usage.json", { day, calls: calls + 1 }, fence); return true;
		},
	};
}
