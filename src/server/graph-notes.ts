import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { PATHS } from "../../config.ts";
import { graphPins, type GraphNote } from "../core/graph-learning.ts";
import { readJsonIfExists } from "../store/read-file.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";

export const graphNoteInput = z.object({ text: z.string(), pins: z.array(z.enum(graphPins)) });

type TrashedNote = GraphNote & { id: string; trashedAt: string };
type StoredNote = GraphNote & { trash?: TrashedNote[]; updatedAt?: string };
const emptyNote = (): GraphNote => ({ text: "", pins: [] });

export function createGraphNotes(file: string) {
	const read = () => new Map(Object.entries((readJsonIfExists(file) ?? {}) as Record<string, StoredNote>));
	const save = (notes: Map<string, StoredNote>) => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		writeFileAtomicSync(file, JSON.stringify(Object.fromEntries(notes)));
	};
	const clear = (id: string) => {
		const notes = read();
		const entry = notes.get(id);
		if (!entry || (!entry.text && !entry.pins.length)) return;
		const { text, pins, trash = [] } = entry;
		notes.set(id, { ...emptyNote(), updatedAt: new Date().toISOString(), trash: [{ text, pins, id: randomUUID(), trashedAt: new Date().toISOString() }, ...trash] });
		save(notes);
	};
	return {
		all(): Map<string, GraphNote> {
			return new Map([...read()].flatMap(([id, { text, pins }]) => text || pins.length ? [[id, { text, pins }]] : []));
		},
		get(id: string): GraphNote {
			const { text, pins } = read().get(id) ?? emptyNote();
			return { text, pins };
		},
		trash(id: string): TrashedNote[] {
			return read().get(id)?.trash ?? [];
		},
		mergePhoneText(id: string, text: string, at: string, base?: string) {
			const notes = read();
			const current: StoredNote = notes.get(id) ?? emptyNote();
			if (current.text === text) return;
			const conflict = current.text !== base;
			const keepLocal = conflict && current.updatedAt && Date.parse(current.updatedAt) >= Date.parse(at);
			const other = keepLocal ? text : current.text;
			const trash = current.trash ?? [];
			if (other && !trash.some(item => item.text === other)) {
				trash.unshift({ id: randomUUID(), text: other, pins: [], trashedAt: new Date().toISOString() });
			}
			notes.set(id, { ...current, trash, ...(keepLocal ? {} : { text, updatedAt: at }) });
			save(notes);
		},
		put(id: string, note: GraphNote) {
			const normalized = { ...note, pins: [...new Set(note.pins)] };
			if (!normalized.text && !normalized.pins.length) {
				clear(id);
				return normalized;
			}
			const notes = read();
			const old = notes.get(id);
			notes.set(id, { ...normalized, updatedAt: old?.text === normalized.text ? old.updatedAt : new Date().toISOString(), trash: old?.trash });
			save(notes);
			return normalized;
		},
		delete: clear,
		restore(id: string, trashId: string): GraphNote | undefined {
			const notes = read();
			const entry = notes.get(id);
			const restored = entry?.trash?.find((note) => note.id === trashId);
			if (!entry || !restored) return undefined;
			const note = {
				text: [entry.text, restored.text].filter(Boolean).join("\n\n"),
				pins: [...new Set([...entry.pins, ...restored.pins])],
			};
			notes.set(id, { ...note, updatedAt: new Date().toISOString(), trash: entry.trash?.filter((item) => item.id !== trashId) });
			save(notes);
			return note;
		},
		pins() {
			return Object.fromEntries([...read()].flatMap(([id, note]) => note.pins.length ? [[id, note.pins]] : []));
		},
	};
}

export const graphNotes = createGraphNotes(path.join(/* turbopackIgnore: true */ PATHS.graph, "notes.json"));
