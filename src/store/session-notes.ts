import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

const VALID_CHAT_ID = /^[A-Za-z0-9_-]+$/;

export class InvalidSessionNoteIdError extends Error {
	constructor(chatId: string) {
		super(`Invalid chat id: ${chatId}`);
		this.name = "InvalidSessionNoteIdError";
	}
}

export interface SessionNoteRecord {
	chatId: string;
	content: string;
	updatedAt: string | null;
	exists: boolean;
}

/** Validate chatId strictly against path traversal and resolve `<notesDir>/<chatId>.md`. */
export function sessionNotePath(chatId: string, notesDir: string = PATHS.sessionNotes): string {
	if (typeof chatId !== "string" || !VALID_CHAT_ID.test(chatId)) {
		throw new InvalidSessionNoteIdError(String(chatId));
	}
	const root = path.resolve(notesDir);
	const file = path.resolve(root, `${chatId}.md`);
	if (path.dirname(file) !== root) {
		throw new InvalidSessionNoteIdError(chatId);
	}
	return file;
}

export function readSessionNote(chatId: string, notesDir: string = PATHS.sessionNotes): SessionNoteRecord {
	const file = sessionNotePath(chatId, notesDir);
	let stat: fs.Stats | undefined;
	try {
		stat = fs.statSync(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { chatId, content: "", updatedAt: null, exists: false };
		}
		throw error;
	}
	const content = fs.readFileSync(file, "utf-8");
	return {
		chatId,
		content,
		updatedAt: stat.mtime.toISOString(),
		exists: true,
	};
}

export function writeSessionNote(chatId: string, content: string, notesDir: string = PATHS.sessionNotes): SessionNoteRecord {
	const file = sessionNotePath(chatId, notesDir);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	writeFileAtomicSync(file, content);
	const stat = fs.statSync(file);
	return {
		chatId,
		content,
		updatedAt: stat.mtime.toISOString(),
		exists: true,
	};
}
