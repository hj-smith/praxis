import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";
import { readJsonIfExists } from "./read-file.ts";

export interface SourceStudyPrefs {
	parkedChapterIds: string[];
	parkedNodeIds: string[];
}

type SourceStudyPrefsFile = Record<string, Partial<SourceStudyPrefs>>;

const file = path.join(/* turbopackIgnore: true */ PATHS.graph, "source-study-prefs.json");

const clean = (value: unknown): string[] => Array.isArray(value)
	? [...new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0))]
	: [];

const normalize = (value: unknown): SourceStudyPrefs => {
	const record = (value && typeof value === "object" ? value : {}) as Partial<SourceStudyPrefs>;
	return { parkedChapterIds: clean(record.parkedChapterIds), parkedNodeIds: clean(record.parkedNodeIds) };
};

function readAll(): SourceStudyPrefsFile {
	const raw = readJsonIfExists(file);
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	return raw as SourceStudyPrefsFile;
}

function writeAll(value: SourceStudyPrefsFile): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	writeFileAtomicSync(file, JSON.stringify(value, null, "\t") + "\n");
}

export const sourceStudyPrefsStore = {
	file,
	read(sourceId: string): SourceStudyPrefs {
		return normalize(readAll()[sourceId]);
	},
	set(sourceId: string, prefs: SourceStudyPrefs): SourceStudyPrefs {
		const all = readAll();
		const next = normalize(prefs);
		all[sourceId] = next;
		writeAll(all);
		return next;
	},
	update(sourceId: string, action: "park_chapter" | "unpark_chapter" | "park_node" | "unpark_node", id: string): SourceStudyPrefs {
		const current = this.read(sourceId);
		const field = action.endsWith("chapter") ? "parkedChapterIds" : "parkedNodeIds";
		const parked = new Set(current[field]);
		if (action.startsWith("park_")) parked.add(id);
		else parked.delete(id);
		return this.set(sourceId, { ...current, [field]: [...parked] });
	},
};
