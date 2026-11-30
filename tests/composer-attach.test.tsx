/** Composer attachment menus and path chips, with linkedom shims for Selection. */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { Composer } from "../components/composer.tsx";
import { attachmentPopupPlacement } from "../components/attach-files-button.tsx";
import { restorePathSelection } from "../components/path-input-dom.ts";
import { quoteFilePath } from "../src/core/file-paths.ts";
import { InteractionLayersProvider, useInteractionLayers, type InteractionLayersController } from "../components/interaction-layers.tsx";

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => { await cleanup?.(); cleanup = undefined; });

async function fixture({ desktop = true } = {}) {
	const { window: win, document: doc } = parseHTML("<html><body><div id='root'></div></body></html>");
	let active: Element = doc.body;
	Object.defineProperty(doc, "activeElement", { get: () => active });
	const selection = {
		anchorNode: null as Node | null, anchorOffset: 0, focusNode: null as Node | null, focusOffset: 0,
		setBaseAndExtent(anchorNode: Node, anchorOffset: number, focusNode: Node, focusOffset: number) {
			Object.assign(this, { anchorNode, anchorOffset, focusNode, focusOffset });
		},
	};
	Object.assign(doc, { getSelection: () => selection, oninput: null });
	win.HTMLElement.prototype.focus = function () { active = this; };
	win.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 200, y: 600, left: 200, right: 240, top: 600, bottom: 640, width: 40, height: 40, toJSON() {} });
	let pickerClicks = 0;
	let folderCalls = 0;
	let fileCalls = 0;
	let fileResult: string[] = [];
	let folderResult: string | null | Error = null;
	const uploads: File[][] = [];
	let upload = async (): Promise<Response> => { throw new Error("Unexpected upload"); };
	let sends = 0;
	let value = "readthis";
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const [name, next] of Object.entries({
		React, window: win, document: doc, Node: win.Node, HTMLElement: win.HTMLElement, Element: win.Element,
		Event: win.Event, CustomEvent: win.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true, innerWidth: 1000, innerHeight: 800,
		fetch: async (url: string, init: RequestInit) => {
			assert.equal(url, "/api/attachments");
			assert.equal(init.method, "POST");
			assert.ok(init.body instanceof FormData);
			uploads.push(init.body.getAll("files") as File[]);
			return upload();
		},
	})) {
		previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: next });
	}
	Object.defineProperty(win, "lh", {
		configurable: true,
		value: desktop ? {
			chooseAttachmentFiles: async () => { fileCalls++; return fileResult; },
			chooseAttachmentFolder: async () => { folderCalls++; if (folderResult instanceof Error) throw folderResult; return folderResult; },
		} : undefined,
	});
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(doc.getElementById("root")!);
	let controller!: InteractionLayersController;
	function Harness() {
		controller = useInteractionLayers();
		return <div data-testid="clipping-dock" data-attachment-composer="" style={{ overflow: "hidden" }}><Composer busy={false} value={value} onChange={(next) => { value = next; draw(); }} onSend={() => { sends++; }} onStop={() => {}} canSend /></div>;
	}
	function draw() { root.render(<InteractionLayersProvider><Harness /></InteractionLayersProvider>); }
	await act(async () => { draw(); });
	const picker = doc.querySelector<HTMLInputElement>('[data-testid="attach-files-input"]')!;
	picker.click = () => { pickerClicks++; };
	cleanup = async () => {
		await act(async () => { root.unmount(); });
		for (const [name, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete (globalThis as Record<string, unknown>)[name];
		}
	};
	const editor = doc.querySelector<HTMLElement>("[data-file-path-input]")!;
	return {
		button: doc.querySelector<HTMLButtonElement>('[data-testid="attach-files"]')!,
		get value() { return value; },
		doc,
		controller,
		get pickerClicks() { return pickerClicks; },
		get folderCalls() { return folderCalls; },
		get fileCalls() { return fileCalls; },
		get sends() { return sends; },
		uploads,
		setUpload(response: typeof upload) { upload = response; },
		setFileResult(result: string[]) { fileResult = result; },
		setFolderResult(result: typeof folderResult) { folderResult = result; },
		async choice(label: string) {
			await act(async () => { Array.from(doc.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((button) => button.textContent === label)!.click(); });
		},
		async resize() { await act(async () => { win.dispatchEvent(new win.Event("resize")); }); },
		async key(key: string) {
			const event = Object.assign(new win.Event("keydown", { bubbles: true, cancelable: true }), { key });
			await act(async () => { controller.captureKeyDown(event as KeyboardEvent); doc.activeElement!.dispatchEvent(event); });
			return event;
		},
		caret(offset: number) {
			editor.focus();
			restorePathSelection(editor, { anchor: offset, focus: offset });
			doc.dispatchEvent(new win.Event("selectionchange"));
		},
		async pick(files: File[]) {
			Object.defineProperty(picker, "files", { configurable: true, value: files });
			await act(async () => { picker.dispatchEvent(new win.Event("change", { bubbles: true })); });
		},
	};
}

describe("attachment popup placement", () => {
	it("centers content-sized choices over the paperclip and leaves 4px above the entire short/multiline composer", () => {
		for (const top of [540, 420]) {
			const placed = attachmentPopupPlacement({ left: 680, right: 720 }, { top }, 58, { width: 1000, height: 800 });
			assert.equal(placed.left + 58 / 2, 700);
			assert.equal(800 - placed.bottom, top - 4);
		}
	});
	it("contains choices and wider error notices at both viewport edges", () => {
		for (const width of [58, 256]) {
			for (const left of [0, 980]) {
				const placed = attachmentPopupPlacement({ left, right: left + 40 }, { top: 540 }, width, { width: 1000, height: 800 });
				assert.ok(placed.left >= 8 && placed.left + width <= 992);
			}
		}
	});
	it("caps to the room above the composer instead of flipping across it", () => {
		const placed = attachmentPopupPlacement({ left: 120, right: 160 }, { top: 70 }, 58, { width: 300, height: 800 });
		assert.equal(placed.maxHeight, 58);
		assert.equal(placed.bottom, 734);
		assert.equal(placed.maxWidth, 284);
	});
});

describe("composer attach button", () => {
	it("the choice menu owns one Escape; a newer modal covers it without dismissing it or submitting the composer", async () => {
		const f = await fixture();
		await act(async () => f.button.click());
		assert.equal(f.controller.getTopLayer()?.kind, "popup");
		const menu = f.doc.querySelector<HTMLElement>('[role="menu"]')!;
		const modal = f.doc.createElement("div"); f.doc.body.append(modal);
		let closed = 0;
		let retire!: () => void;
		await act(async () => { retire = f.controller.register({ id: "newer-modal", kind: "modal", ownerId: null, rootRef: { current: modal }, onClose: () => { closed++; retire(); return "closed"; } }); });
		assert.equal(f.controller.isElementEligible(menu), false);
		await act(async () => modal.dispatchEvent(new window.Event("pointerdown", { bubbles: true })));
		assert.equal(f.doc.querySelector('[role="menu"]') !== null, true, "outside events belonging to a covering modal leave the lower popup intact");
		await f.key("Escape");
		assert.equal(closed, 1);
		assert.equal(f.doc.querySelector('[role="menu"]') !== null, true, "the same Escape cannot close both owners");
		const escape = await f.key("Escape");
		assert.equal(escape.defaultPrevented, true);
		assert.equal(f.doc.querySelector('[role="menu"]'), null);
		assert.equal(f.doc.activeElement === f.button, true);
		assert.equal(f.sends, 0);
		modal.remove();
	});

	it("server renders an enabled paperclip between the input and Send", () => {
		const html = renderToStaticMarkup(<Composer busy={false} value="" onChange={() => {}} onSend={() => {}} onStop={() => {}} canSend={false} />);
		const attachButton = html.match(/<button[^>]*data-testid="attach-files"[^>]*>/)?.[0];
		assert.ok(attachButton);
		assert.match(attachButton, /aria-label="Attach files"/);
		assert.doesNotMatch(attachButton, /\bdisabled=/);
		const editor = html.indexOf("data-file-path-input");
		const attach = html.indexOf('data-testid="attach-files"');
		const send = html.indexOf('aria-label="Send"');
		assert.ok(editor >= 0 && editor < attach && attach < send, "the paperclip follows the input and precedes Send");
		assert.ok(html.includes('type="file"') && !html.includes("accept="), "any file type");
	});

	it("desktop offers upload, native files and a native folder; local files insert multiple chips at the caret", async () => {
		const f = await fixture();
		assert.equal(f.button.disabled, false);
		f.caret(4);
		await act(async () => { f.button.click(); });
		assert.deepEqual(Array.from(f.doc.querySelectorAll('[role="menuitem"]')).map((item) => item.textContent), ["Upload files", "Local files", "Local folder"]);
		const paths = ["/course/week 3.pdf", "/photos/board.jpg"];
		f.setFileResult(paths);
		await f.choice("Local files");
		assert.equal(f.value, `read ${paths.map(quoteFilePath).join(" ")} this`);
		assert.equal(f.fileCalls, 1);
		assert.equal(f.folderCalls, 0);
		assert.equal(f.pickerClicks, 0);
		assert.deepEqual(f.uploads, []);
	});

	it("Folder inserts exactly one directory path (including empty folders) at the saved caret, without file selection or submits", async () => {
		const f = await fixture();
		f.caret(4);
		f.setFolderResult("/course/empty folder");
		await act(async () => { f.button.click(); });
		await f.choice("Local folder");
		assert.equal(f.value, "read `/course/empty folder/` this");
		assert.ok(f.doc.querySelector(".lucide-folder"));
		assert.equal(f.folderCalls, 1);
		assert.equal(f.pickerClicks, 0);
		assert.deepEqual(f.uploads, []);
		assert.equal(f.sends, 0);
		assert.equal(f.doc.querySelector('[role="menu"]'), null);
		assert.equal(f.doc.querySelector("[webkitdirectory]"), null);
	});

	for (const result of [null, "relative/folder", new Error("cancel/failure")]) it(`folder cancellation or error preserves the draft (${String(result)})`, async () => {
		const f = await fixture();
		f.caret(4);
		f.setFolderResult(result);
		await act(async () => { f.button.click(); });
		await f.choice("Local folder");
		assert.equal(f.value, "readthis");
		assert.equal(f.sends, 0);
		assert.equal(f.pickerClicks, 0);
		const reason = result instanceof Error ? result.message : result === null ? undefined : "Expected a single-line rooted file path";
		assert.equal(f.doc.querySelector('[role="status"]')?.textContent, reason);
	});

	it("choices and errors portal outside the dock's clipping boundary, without removing dock clipping", async () => {
		const f = await fixture();
		const dock = f.doc.querySelector('[data-testid="clipping-dock"]')!;
		await act(async () => { f.button.click(); });
		const menu = f.doc.querySelector<HTMLElement>('[role="menu"]')!;
		assert.equal(menu.parentElement, f.doc.body);
		assert.equal(dock.contains(menu), false);
		assert.equal(menu.style.position, "fixed");
		assert.equal(menu.style.bottom, "204px");
		assert.notEqual(menu.style.visibility, "hidden");
		f.setFolderResult(new Error("fixture failure"));
		await f.choice("Local folder");
		const notice = f.doc.querySelector<HTMLElement>('[role="status"]')!;
		assert.equal(notice.parentElement, f.doc.body);
		assert.equal(dock.contains(notice), false);
		assert.equal(notice.style.position, "fixed");
		assert.equal((dock as HTMLElement).style.overflow, "hidden");
		assert.equal(f.value, "readthis");
	});

	it("reanchors above the marked composer when its multiline boundary moves, not above the button", async () => {
		const f = await fixture();
		await act(async () => { f.button.click(); });
		const dock = f.doc.querySelector<HTMLElement>('[data-testid="clipping-dock"]')!;
		dock.getBoundingClientRect = () => ({ x: 100, y: 450, left: 100, right: 800, top: 450, bottom: 650, width: 700, height: 200, toJSON() {} });
		await f.resize();
		assert.equal(f.doc.querySelector<HTMLElement>('[role="menu"]')!.style.bottom, "354px");
	});

	it("paperclip menu focuses choices, supports arrows/Escape, and never submits a draft", async () => {
		const f = await fixture();
		f.caret(4);
		await act(async () => { f.button.click(); });
		assert.equal(f.doc.activeElement!.textContent, "Upload files");
		assert.equal((await f.key("ArrowDown")).defaultPrevented, true);
		assert.equal(f.doc.activeElement!.textContent, "Local files");
		await f.key("ArrowUp");
		assert.equal(f.doc.activeElement!.textContent, "Upload files");
		await f.key("End");
		assert.equal(f.doc.activeElement!.textContent, "Local folder");
		await f.key("Home");
		assert.equal(f.doc.activeElement!.textContent, "Upload files");
		assert.equal((await f.key("Escape")).defaultPrevented, true);
		assert.equal(f.doc.activeElement, f.button);
		assert.equal(f.doc.querySelector('[role="menu"]'), null);
		assert.equal(f.button.getAttribute("aria-expanded"), "false");
		assert.equal(f.value, "readthis");
		assert.equal(f.sends, 0);
	});

	it("cancelled upload selection preserves the draft and sends no request", async () => {
		const f = await fixture();
		await act(async () => { f.button.click(); });
		await f.choice("Upload files");
		await f.pick([]);
		assert.equal(f.value, "readthis");
		assert.deepEqual(f.uploads, []);
		assert.equal(f.sends, 0);
	});

	it("browser: native file selection uploads multiple files and inserts server paths after the busy state", async () => {
		const f = await fixture({ desktop: false });
		assert.equal(f.button.disabled, false);
		f.caret(4);
		await act(async () => { f.button.click(); });
		assert.deepEqual(Array.from(f.doc.querySelectorAll('[role="menuitem"]'), (item) => item.textContent), ["Upload files"]);
		assert.match(f.doc.querySelector('[role="menu"]')!.textContent!, /paste the full path/);
		await f.choice("Upload files");
		assert.equal(f.pickerClicks, 1);
		const files = [new File(["pdf"], "讲义.pdf"), new File(["data"], "数据.xlsx")];
		const paths = ["D:\\data\\attachments\\2026-12-01\\讲义.pdf", "D:\\data\\attachments\\2026-12-01\\数据.xlsx"];
		const pending = Promise.withResolvers<Response>();
		f.setUpload(() => pending.promise);
		await f.pick(files);
		assert.equal(f.button.getAttribute("aria-busy"), "true");
		assert.equal(f.button.disabled, true);
		assert.deepEqual(f.uploads, [files]);
		assert.equal(f.value, "readthis");
		await act(async () => { pending.resolve(Response.json({ paths })); });
		assert.equal(f.button.disabled, false);
		assert.equal(f.value, `read ${paths.map(quoteFilePath).join(" ")} this`);
	});

	it("upload errors display the server's original reason and preserve the draft", async () => {
		const f = await fixture({ desktop: false });
		const error = "EACCES: permission denied, open 'D:\\data\\attachments\\讲义.pdf'";
		f.setUpload(async () => Response.json({ error }, { status: 500 }));
		await act(async () => { f.button.click(); });
		await f.choice("Upload files");
		await f.pick([new File(["pdf"], "讲义.pdf")]);
		assert.equal(f.doc.querySelector('[role="status"]')?.textContent, error);
		assert.equal(f.button.disabled, false);
		assert.equal(f.value, "readthis");
	});
});
