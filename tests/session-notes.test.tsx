import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { PATHS } from "../config.ts";
import { GET, PUT } from "../app/api/chats/[id]/notes/route.ts";
import { InvalidSessionNoteIdError, readSessionNote, sessionNotePath, writeSessionNote } from "../src/store/session-notes.ts";
import { appendMarkdownToNotes, createAddToNotesAction, formatSelectionForNotes } from "../components/session-notes-actions.ts";
import { SessionNotesPanel } from "../components/session-notes-panel.tsx";

const tempNotesRoot = fs.mkdtempSync(path.join(os.tmpdir(), "praxis-session-notes-test-"));
const createdRouteIds: string[] = [];

after(() => {
	fs.rmSync(tempNotesRoot, { recursive: true, force: true });
	for (const id of createdRouteIds) {
		try { fs.unlinkSync(path.join(PATHS.sessionNotes, `${id}.md`)); } catch { /* already gone */ }
	}
});

describe("session-notes store & path traversal protection", () => {
	it("rejects path traversal and invalid chatIds", () => {
		for (const bad of ["", "..", "../secret", "..\\evil", "a/b", "a\\b", "chat.md", "chat id", "%2e%2e", "chat\0id"]) {
			assert.throws(() => sessionNotePath(bad, tempNotesRoot), InvalidSessionNoteIdError, `expected reject for ${JSON.stringify(bad)}`);
		}
	});

	it("reads absent note as empty and writes atomically to <chatId>.md", () => {
		const before = readSessionNote("chat_unit_1", tempNotesRoot);
		assert.deepEqual(before, { chatId: "chat_unit_1", content: "", updatedAt: null, exists: false });

		const written = writeSessionNote("chat_unit_1", "# Notes\n\n- $E = mc^2$\n", tempNotesRoot);
		assert.equal(written.exists, true);
		assert.ok(written.updatedAt);
		assert.equal(fs.readFileSync(path.join(tempNotesRoot, "chat_unit_1.md"), "utf-8"), "# Notes\n\n- $E = mc^2$\n");

		const afterRead = readSessionNote("chat_unit_1", tempNotesRoot);
		assert.equal(afterRead.content, "# Notes\n\n- $E = mc^2$\n");
		assert.equal(afterRead.exists, true);
	});
});

describe("/api/chats/[id]/notes route", () => {
	it("GET and PUT persist local markdown without touching chat records, and block traversal with 400", async () => {
		const id = `chat_notes_route_${Date.now().toString(36)}`;
		createdRouteIds.push(id);

		const getEmpty = await GET(new Request(`http://localhost/api/chats/${id}/notes`), { params: Promise.resolve({ id }) });
		assert.equal(getEmpty.status, 200);
		const emptyBody = await getEmpty.json() as { content: string; exists: boolean };
		assert.equal(emptyBody.content, "");
		assert.equal(emptyBody.exists, false);

		const putRes = await PUT(
			new Request(`http://localhost/api/chats/${id}/notes`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ content: "## Key idea\n\n> Quoted line\n" }),
			}),
			{ params: Promise.resolve({ id }) },
		);
		assert.equal(putRes.status, 200);
		const putBody = await putRes.json() as { content: string; exists: boolean };
		assert.equal(putBody.exists, true);
		assert.equal(putBody.content, "## Key idea\n\n> Quoted line\n");

		// Never writes into chats/ transcript directory
		assert.equal(fs.existsSync(path.join(PATHS.chats, `${id}.json`)), false);

		const getSaved = await GET(new Request(`http://localhost/api/chats/${id}/notes`), { params: Promise.resolve({ id }) });
		assert.equal(getSaved.status, 200);
		const savedBody = await getSaved.json() as { content: string; exists: boolean };
		assert.equal(savedBody.content, "## Key idea\n\n> Quoted line\n");

		// Path traversal blocked with 400 on both GET and PUT
		for (const bad of ["../auth", "..\\settings", "a/b", "chat.json"]) {
			const badGet = await GET(new Request("http://localhost/api/chats/x/notes"), { params: Promise.resolve({ id: bad }) });
			assert.equal(badGet.status, 400);
			const badPut = await PUT(
				new Request("http://localhost/api/chats/x/notes", {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ content: "pwned" }),
				}),
				{ params: Promise.resolve({ id: bad }) },
			);
			assert.equal(badPut.status, 400);
		}
	});
});

describe("selection formatting & SessionNotesPanel (never sends to model)", () => {
	let root: Root | undefined;
	let restoreGlobals: (() => void) | undefined;

	afterEach(async () => {
		await act(async () => { root?.unmount(); });
		root = undefined;
		restoreGlobals?.();
		restoreGlobals = undefined;
	});

	it("formats multi-line selection with math into Markdown blockquote and appends cleanly", () => {
		const quoted = formatSelectionForNotes("First line\n\nSecond line with $a^2+b^2=c^2$");
		assert.equal(quoted, "> First line\n>\n> Second line with $a^2+b^2=c^2$");
		assert.equal(appendMarkdownToNotes("", quoted), `${quoted}\n`);
		assert.equal(appendMarkdownToNotes("# Existing", quoted), `# Existing\n\n${quoted}\n`);
	});

	it("Add to Notes appends selected text to local notes via PUT /notes and never sends to any model endpoint", async (t) => {
		const dom = parseHTML("<html><body><div id='root'></div></body></html>");
		const globals = {
			React,
			window: dom.window,
			document: dom.document,
			HTMLElement: dom.window.HTMLElement,
			IS_REACT_ACT_ENVIRONMENT: true,
		};
		const saved = new Map(Object.keys(globals).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
		Object.assign(globalThis, globals);
		restoreGlobals = () => {
			for (const [k, d] of saved) {
				if (d) Object.defineProperty(globalThis, k, d);
				else Reflect.deleteProperty(globalThis, k);
			}
		};

		const requests: Array<{ url: string; method: string; body?: string }> = [];
		let serverNote = "# My Notes";
		t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
			const method = init?.method ?? "GET";
			requests.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });
			if (url === "/api/chats/chat_sel/notes" && method === "GET") {
				return Response.json({ chatId: "chat_sel", content: serverNote, exists: true, updatedAt: new Date().toISOString() });
			}
			if (url === "/api/chats/chat_sel/notes" && method === "PUT") {
				serverNote = (JSON.parse(String(init?.body)) as { content: string }).content;
				return Response.json({ chatId: "chat_sel", content: serverNote, exists: true, updatedAt: new Date().toISOString() });
			}
			throw new Error(`Unexpected request: ${method} ${url}`);
		});

		const addedSnippets: string[] = [];
		const action = createAddToNotesAction({ onAdd: (md) => addedSnippets.push(md) });
		const handled = action.onSelect({
			messageId: "m1",
			range: {} as Range,
			selector: { text: "Entropy increases.\nSecond law.", start: 0, end: 30, prefix: "", suffix: "" },
		});
		assert.equal(handled, true);
		assert.deepEqual(addedSnippets, ["> Entropy increases.\n> Second law."]);

		root = createRoot(dom.document.querySelector("#root")!);
		await act(async () => {
			root!.render(
				<SessionNotesPanel
					chatId="chat_sel"
					pendingAppend={{ id: 1, markdown: addedSnippets[0]! }}
				/>,
			);
		});

		const editor = dom.document.querySelector<HTMLTextAreaElement>("[data-testid='notes-editor']")!;
		assert.equal(editor.value, "# My Notes\n\n> Entropy increases.\n> Second law.\n");
		assert.equal(serverNote, "# My Notes\n\n> Entropy increases.\n> Second law.\n");

		// Switch to Preview mode and verify rendered content
		const previewBtn = dom.document.querySelector<HTMLElement>("[data-testid='notes-mode-preview']")!;
		await act(async () => { previewBtn.click(); });
		const preview = dom.document.querySelector<HTMLElement>("[data-testid='notes-preview']")!;
		assert.ok(preview.textContent!.includes("Entropy increases."));

		// Clear via two-step inline confirmation
		const clearBtn = dom.document.querySelector<HTMLElement>("[data-testid='notes-clear']")!;
		await act(async () => { clearBtn.click(); });
		const confirmBtn = dom.document.querySelector<HTMLElement>("[data-testid='notes-clear-confirm']")!;
		await act(async () => { confirmBtn.click(); });
		assert.equal(serverNote, "");

		// Verify EVERY single network request was ONLY to /api/chats/chat_sel/notes (never model/chat stream)
		assert.ok(requests.length >= 3);
		assert.ok(requests.every(r => r.url === "/api/chats/chat_sel/notes"));
	});
});
