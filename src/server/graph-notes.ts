import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { PATHS } from "../../config.ts";
import { graphPins, type GraphNote } from "../core/graph-learning.ts";
import { readJsonIfExists } from "../store/read-file.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";

export const graphNoteInput = z.object({ text: z.string(), pins: z.array(z.enum(graphPins)) });

export function createGraphNotes(file: string) {
	const read = () => new Map(Object.entries((readJsonIfExists(file) ?? {}) as Record<string, GraphNote>));
	const save = (notes: Map<string, GraphNote>) => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		writeFileAtomicSync(file, JSON.stringify(Object.fromEntries(notes)));
	};
	return {
		all: read,
		get(id: string): GraphNote {
			return read().get(id) ?? { text: "", pins: [] };
		},
		put(id: string, note: GraphNote) {
			const notes = read();
			const normalized = { ...note, pins: [...new Set(note.pins)] };
			if (normalized.text || normalized.pins.length) notes.set(id, normalized);
			else notes.delete(id);
			save(notes);
			return normalized;
		},
		delete(id: string) {
			const notes = read();
			if (notes.delete(id)) save(notes);
		},
		pins() {
			return Object.fromEntries([...read()].flatMap(([id, note]) => note.pins.length ? [[id, note.pins]] : []));
		},
	};
}

export const graphNotes = createGraphNotes(path.join(/* turbopackIgnore: true */ PATHS.graph, "notes.json"));
