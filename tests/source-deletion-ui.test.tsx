import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { after, afterEach, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { ChainTableOverlay } from "../components/chain-table.tsx";
import { SourceFolderTree } from "../components/source-folder-tree.tsx";
import { MinimalHome } from "../components/minimal-home.tsx";
import { ServerEventsProvider } from "../components/server-events.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { I18nProvider } from "../lib/i18n/index.ts";
import { installModalDom } from "./modal-dom.ts";
import type { GraphNode, SourceDirectory } from "../src/core/index.ts";
const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true });
const restoreDom = installModalDom(dom);
dom.window.HTMLInputElement.prototype.select = function () {};
after(restoreDom);
// linkedom does not implement native checkbox activation. Preserve click
// dispatch while supplying the browser's pre-click checked-state transition.
const nativeClick = dom.window.HTMLInputElement.prototype.click;
dom.window.HTMLInputElement.prototype.click = function () { if (this.type === "checkbox") this.checked = !this.checked; nativeClick.call(this); };
let root: Root | undefined, host: HTMLDivElement | undefined;
const originalFetch = globalThis.fetch;
afterEach(async () => {
	await act(async () => { root?.unmount(); }); root = undefined;
	// FocusScope dispatches its unmount event after React cleanup.
	await new Promise(resolve => setTimeout(resolve, 5));
	host?.remove(); globalThis.fetch = originalFetch;
});
const directory = (): SourceDirectory => ({ organization: { version: 1, folders: [], placements: {} }, sources: ["a", "b"].map((id) => ({ id, kind: "notes", label: `${id} book`, createdAt: "now" })) });
async function mount(children: React.ReactNode) {
	host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
	await update(children);
}
async function update(children: React.ReactNode) {
	await act(async () => { root!.render(<InteractionLayersProvider><ServerEventsProvider connect={() => ({ close() {}, onOpen() {}, onEvent() {} })}>{children}</ServerEventsProvider></InteractionLayersProvider>); });
}
async function click(id: string) {
	const element = document.querySelector<HTMLElement>(`[data-testid="${id}"]`); assert.ok(element, id);
	await act(async () => { element.click(); });
}
it("the source tree lists unreadable library files and saves their folder's display name", async () => {
	const folder = { id: "library", path: "D:\\papers", files: [{ filePath: "D:\\papers\\damaged.pdf", status: "failed", reason: "PDF 读取失败：缺少尾部索引" }] };
	const saves: unknown[] = [];
	globalThis.fetch = async (input, init) => {
		if (String(input) !== "/api/library") return Response.json(directory());
		if (init?.method === "PATCH") {
			const action = JSON.parse(String(init.body));
			saves.push(action);
			return Response.json({ roots: [{ ...folder, displayName: action.displayName }] });
		}
		return Response.json({ roots: [folder] });
	};
	await mount(<I18nProvider initialLocale="zh-CN"><ChainTableOverlay open nodes={[]} chains={[]} sessions={{}} fileSources={{}} onClose={() => {}} /></I18nProvider>);
	await click("library-source-toggle");
	const root = document.querySelector('[data-testid="library-source-folder-library"]')!;
	assert.match(root.querySelector("summary")!.textContent!, /damaged\.pdf.*读取失败/);
	await act(async () => { root.querySelector("details")!.setAttribute("open", ""); });
	assert.match(root.querySelector("details[open]")!.textContent!, /缺少尾部索引/);
	await act(async () => { root.querySelector("button")!.click(); });
	const editor = root.querySelector<HTMLInputElement>('[data-testid="source-name-input"]')!;
	editor.value = "论文";
	const enter = new window.Event("keydown", { bubbles: true, cancelable: true });
	Object.assign(enter, { key: "Enter" });
	await act(async () => { editor.dispatchEvent(enter); });
	assert.deepEqual(saves, [{ id: "library", displayName: "论文" }]);
	assert.equal(root.querySelector("button")!.textContent, "论文");
});

it("a failed direct deletion shows the error and refreshes partial results", async () => {
	let current = directory(), revisions = 0;
	const requests: { sourceIds: string[]; folderIds: string[]; deleteSessions: boolean }[] = [];
	globalThis.fetch = async (_url, init) => {
		if (init?.method === "DELETE") {
			requests.push(JSON.parse(init.body as string));
			current = { ...current, sources: current.sources.filter((s) => s.id !== "a") };
			if (requests.length === 1) return Response.json({ error: "Some entries may already have been removed; refresh or retry." }, { status: 500 });
			return Response.json({ ...current, graphRevision: 1 });
		}
		return Response.json(current);
	};
	const onRevision = () => { revisions++; }; window.addEventListener("lh:graph-revision", onRevision);
	try {
		await mount(<ChainTableOverlay open nodes={[]} chains={[]} sessions={{}} fileSources={{}} onClose={() => {}} />);
		await click("cluster-checkbox-a"); await click("chain-delete");
		assert.match(document.querySelector('[data-testid="source-delete-failure"]')!.textContent!, /Some entries/);
		assert.equal(document.querySelector('[data-testid="cluster-checkbox-a"]'), null);
		assert.equal(document.querySelector('[data-testid="chain-selection-bar"]'), null);
		assert.equal(document.querySelector('[data-testid="delete-source-dialog"]'), null);
		assert.deepEqual(requests, [{ sourceIds: ["a"], folderIds: [], deleteSessions: false }]);
		assert.equal(revisions, 1, "even a partial/ambiguous failure refreshes graph content");
	} finally { window.removeEventListener("lh:graph-revision", onRevision); }
});
it("clearing ordinary source selection does not clear the caller's independent practice node picks", async () => {
	let changes = 0; globalThis.fetch = async () => Response.json(directory());
	await mount(<ChainTableOverlay open nodes={[]} chains={[]} sessions={{}} fileSources={{}} controlledSelection={new Set(["practice-node"])} onSelectionChange={() => { changes++; }} onClose={() => {}} />);
	await click("cluster-checkbox-a"); assert.match(document.querySelector('[data-testid="chain-selected-summary"]')!.textContent!, /1 source/);
	await click("chain-clear"); assert.equal(document.querySelector('[data-testid="chain-selection-bar"]'), null); assert.equal(changes, 0);
});
const practiceDirectory = (): SourceDirectory => ({
	organization: { version: 1, folders: [{ id: "f", name: "Mixed folder", parentId: null, createdAt: "now" }], placements: { a: { folderId: "f" }, b: { folderId: "f" }, practice: { folderId: "f" } } },
	sources: [...directory().sources, { id: "practice", kind: "chat", chatKind: "practice", label: "Hidden practice", createdAt: "now" }],
});
it("moving a nonempty source folder to the bin asks for confirmation only on permanent deletion", async () => {
	let current = practiceDirectory();
	const requests: string[] = [];
	const render = () => <SourceFolderTree directory={current} groups={[]} query="" sort={{ col: "name", dir: 1 }}
		renderSource={() => null} expanded={new Set()} onToggleExpanded={() => {}} selection={new Set()} selectedFolders={new Set()}
		onToggleNodes={() => {}} onToggleFolder={() => {}} onAction={async () => {}} />;
	globalThis.fetch = async (input, init) => {
		const url = String(input);
		requests.push(`${init?.method} ${url}`);
		if (url.endsWith("/restore")) delete current.organization.folders[0]!.trashedAt;
		else if (url.includes("?purge=1")) current = directory();
		else current.organization.folders[0]!.trashedAt = "2026-11-30T00:00:00.000Z";
		return Response.json({ ...current, graphRevision: 1, deletedChatIds: [] });
	};
	await mount(render());
	await click("trash-source-folder-f");
	assert.equal(document.querySelector('[data-testid="delete-folder-dialog"]'), null);
	await update(render());
	assert.equal(document.querySelector('[data-testid="folder-row-f"]'), null);
	await click("source-folder-trash");
	await click("restore-folder-f");
	await update(render());
	assert.ok(document.querySelector('[data-testid="folder-row-f"]'));
	await click("trash-source-folder-f");
	await update(render());
	await click("purge-folder-f");
	assert.ok(document.querySelector('[data-testid="delete-folder-dialog"]'));
	assert.equal(document.querySelector<HTMLInputElement>('[data-testid="delete-traces-checkbox"]')?.checked, false);
	await click("delete-confirm");
	await update(render());
	assert.equal(document.querySelector('[data-testid="purge-folder-f"]'), null);
	assert.deepEqual(requests, [
		"DELETE /api/graph/sources/folders/f",
		"POST /api/graph/sources/folders/f/restore",
		"DELETE /api/graph/sources/folders/f",
		"DELETE /api/graph/sources/folders/f?purge=1&mode=preserve-graph",
	]);
});

const sourceNode = (id: string, source: string): GraphNode => ({ id, name: id, statement: id, aliases: [], createdAt: "now", provenance: [{ chatId: source, messageId: "m" }] });
it("practice provenance rows never flash before the source inventory arrives", async () => {
	let respond!: (response: Response) => void;
	globalThis.fetch = () => new Promise((resolve) => { respond = resolve; });
	await mount(<ChainTableOverlay open nodes={[sourceNode("historical", "practice")]} chains={[]} sessions={{ practice: "Hidden practice" }} fileSources={{}} onClose={() => {}} />);
	assert.equal(document.querySelector('[data-testid="cluster-group-practice"]'), null);
	await act(async () => { respond(Response.json(practiceDirectory())); });
	assert.equal(document.querySelector('[data-testid="cluster-group-practice"]'), null);
	assert.ok(document.querySelector('[data-testid="folder-checkbox-f"]'));
});
for (const selectMode of [false, true]) it(`reopening ${selectMode ? "practice picking" : "chains browsing"} waits for fresh source kinds before showing cached/provenance groups`, async () => {
	globalThis.fetch = async () => Response.json(directory());
	const changes: string[][] = [];
	const visible = sourceNode("visible", "a"), historical = sourceNode("historical", "practice"), unknown = sourceNode("legacy-unknown", "unknown");
	const overlay = (open: boolean, nodes = [visible]) => <ChainTableOverlay open={open} selectMode={selectMode} nodes={nodes} chains={[]} sessions={{ practice: "New practice" }} fileSources={{}} controlledSelection={new Set(["visible"])} onSelectionChange={(next) => changes.push([...next])} onClose={() => {}} />;
	await mount(overlay(true));
	assert.ok(document.querySelector('[data-testid="cluster-group-a"]'), "first opening loads and caches the inventory");
	await update(overlay(false));
	let respond!: (response: Response) => void;
	globalThis.fetch = () => new Promise((resolve) => { respond = resolve; });
	await update(overlay(true, [visible, historical, unknown]));
	assert.equal(document.querySelector('[data-testid="cluster-group-practice"]') === null, true, "a new practice source cannot flash through the old inventory");
	assert.equal(document.querySelector('[data-testid="cluster-checkbox-practice"]') === null, true, "the stale source cannot be selected while the refresh is delayed");
	assert.equal(document.querySelector('[data-testid="cluster-group-unknown"]') === null, true, "wait for classification, not just an old nonempty inventory");
	await act(async () => { respond(Response.json({ ...directory(), sources: [...directory().sources, { id: "practice", kind: "chat", chatKind: "practice", label: "New practice", createdAt: "now" }] })); });
	assert.equal(document.querySelector('[data-testid="cluster-group-practice"]'), null);
	assert.ok(document.querySelector('[data-testid="cluster-group-a"]'));
	assert.ok(document.querySelector('[data-testid="cluster-group-unknown"]'), "genuinely unknown provenance remains visible after a successful read");
	if (selectMode) assert.equal(document.querySelector('[data-testid="chain-selected-summary"]')!.textContent, "1 node → 1 chain");
	assert.deepEqual(changes, [], "closing/refreshing never rewrites caller-owned picks");
});

it("an older opening's late mutation reply cannot unlock a reopened tree with stale source kinds", async () => {
	let finishDelete!: (response: Response) => void;
	globalThis.fetch = (_url, init) => init?.method === "DELETE" ? new Promise((resolve) => { finishDelete = resolve; }) : Promise.resolve(Response.json(directory()));
	const overlay = (open: boolean, nodes: GraphNode[] = []) => <ChainTableOverlay open={open} nodes={nodes} chains={[]} sessions={{ practice: "New practice" }} fileSources={{}} onClose={() => {}} />;
	await mount(overlay(true)); await click("cluster-checkbox-a"); await click("chain-delete");
	await update(overlay(false));
	const reads: ((response: Response) => void)[] = [];
	globalThis.fetch = () => new Promise((resolve) => { reads.push(resolve); });
	await update(overlay(true, [sourceNode("historical", "practice")]));
	await act(async () => { finishDelete(Response.json({ ...directory(), graphRevision: 1 })); });
	assert.equal(document.querySelector('[data-testid="cluster-group-practice"]') === null, true, "the old response cannot reinstall stale visible groups");
	assert.equal(reads.length, 2, "reopening and the completed deletion each request fresh metadata");
	await act(async () => { for (const respond of reads) respond(Response.json({ ...directory(), sources: [...directory().sources, { id: "practice", kind: "chat", chatKind: "practice", label: "New practice", createdAt: "now" }] })); });
	assert.equal(document.querySelector('[data-testid="cluster-group-practice"]'), null);
	assert.ok(document.querySelector('[data-testid="cluster-group-a"]'));
});

it("folder selection, counts and direct knowledge deletion exclude hidden practice sessions", async () => {
	let current = practiceDirectory();
	const requests: { sourceIds: string[]; folderIds: string[]; deleteSessions: boolean }[] = [];
	globalThis.fetch = async (_url, init) => {
		if (init?.method === "DELETE") { requests.push(JSON.parse(init.body as string)); current = { ...current, sources: current.sources.filter((s) => s.chatKind === "practice") }; }
		return Response.json(current);
	};
	await mount(<ChainTableOverlay open nodes={[sourceNode("historical", "practice")]} chains={[]} sessions={{ practice: "Hidden practice" }} fileSources={{}} onClose={() => {}} />);
	await click("folder-checkbox-f");
	assert.equal(document.querySelector('[data-testid="chain-selected-summary"]')!.textContent, "2 sources · 1 folder");
	await click("folder-icon-f");
	assert.equal(document.querySelector('[data-testid="cluster-checkbox-practice"]'), null);
	for (const id of ["a", "b"]) assert.equal(document.querySelector<HTMLInputElement>(`[data-testid="cluster-checkbox-${id}"]`)!.checked, true);
	await click("chain-delete");
	assert.equal(document.querySelector('[data-testid="delete-source-dialog"]'), null);
	assert.deepEqual(requests, [{ sourceIds: ["a", "b"], folderIds: ["f"], deleteSessions: false }]);
	assert.ok(document.querySelector('[data-testid="folder-checkbox-f"]'), "the container for a kept hidden session survives");
});
it("practice folder picking omits practice-born groups and retains caller-owned picks", async () => {
	globalThis.fetch = async () => Response.json(practiceDirectory());
	const changes: string[][] = [];
	await mount(<ChainTableOverlay open selectMode nodes={[sourceNode("visible", "a"), sourceNode("historical", "practice")]} chains={[]} sessions={{ practice: "Hidden practice" }} fileSources={{}} controlledSelection={new Set(["already-picked"])} onSelectionChange={(next) => changes.push([...next])} onClose={() => {}} />);
	assert.deepEqual(changes, [], "rendering does not mutate existing practice picks");
	await click("folder-checkbox-f");
	assert.deepEqual(changes, [["already-picked", "visible"]]);
	assert.equal(document.querySelector('[data-testid="chain-delete"]'), null);
});

it("minimal home refreshes its snapshot and summary immediately after source deletion, without a reload", async () => {
	let current = directory(); current.sources = current.sources.slice(0, 1);
	globalThis.fetch = async (url, init) => {
		if (init?.method === "DELETE") { current = { ...current, sources: [] }; return Response.json({ ...current, graphRevision: 1 }); }
		if (url === "/api/graph/sources") return Response.json(current);
		if (url === "/api/graph") return Response.json({ propositions: [], chains: [], sessions: {}, fileSources: current.sources.length ? { a: "a.md" } : {} });
		if (url === "/api/chats") return Response.json({ chats: [] });
		throw new Error("No synthetic cost response");
	};
	await mount(<MinimalHome />);
	assert.match(document.querySelector('[data-testid="knowledge-summary"]')!.textContent!, /1 imported note/);
	await click("open-chain-table"); await click("cluster-checkbox-a"); await click("chain-delete");
	assert.match(document.querySelector('[data-testid="knowledge-summary"]')!.textContent!, /0 imported notes/);
	assert.equal(document.querySelector('[data-testid="cluster-checkbox-a"]'), null);
});

it("direct deletion with sessions feeds the folder trash panel, which confirms only purge", async () => {
	const initial = directory();
	let current = { ...initial, sourceTrash: [] as unknown[] };
	const calls: string[] = [];
	let confirmations = 0, accepted = false;
	const prior = Object.getOwnPropertyDescriptor(window, "confirm");
	Object.defineProperty(window, "confirm", { configurable: true, value: () => { confirmations++; return accepted; } });
	globalThis.fetch = async (url, init) => {
		if (init?.method) {
			calls.push(`${init.method} ${url}`);
			if (url === "/api/graph/sources") {
				assert.deepEqual(JSON.parse(init.body as string), { sourceIds: ["a"], folderIds: [], deleteSessions: true });
				current = { ...current, sources: initial.sources.slice(1), sourceTrash: [{ mutationId: "mut_batch", at: "2026-11-30T03:16:00Z", sourceCount: 1, sourceNames: ["a book"], nodeCount: 2, chainCount: 1 }] };
			} else current = { ...initial, sourceTrash: [], sources: init.method === "POST" ? initial.sources : initial.sources.slice(1) };
		}
		return Response.json({ ...current, graphRevision: calls.length });
	};
	try {
		await mount(<I18nProvider initialLocale="zh-CN"><ChainTableOverlay open nodes={[]} chains={[]} sessions={{}} fileSources={{}} onClose={() => {}} /></I18nProvider>);
		await click("cluster-checkbox-a"); await click("chain-delete-with-sessions");
		assert.equal(confirmations, 0);
		assert.equal(document.querySelector('[data-testid="cluster-checkbox-a"]'), null);
		await click("source-folder-trash");
		assert.match(document.querySelector('[data-testid="source-trash-mut_batch"]')!.textContent!, /删除了 1 份资料.*a book.*11:16.*北京时间.*连带删除 2 个知识点.*连带删除 1 条推理链/s);
		await click("restore-source-trash-mut_batch");
		assert.equal(confirmations, 0);
		assert.ok(document.querySelector('[data-testid="cluster-checkbox-a"]'));
		await click("cluster-checkbox-a"); await click("chain-delete-with-sessions");
		await click("purge-source-trash-mut_batch");
		assert.equal(confirmations, 1);
		assert.equal(calls.length, 3);
		accepted = true;
		await click("purge-source-trash-mut_batch");
		assert.equal(confirmations, 2);
		assert.equal(document.querySelector('[data-testid="source-trash-mut_batch"]'), null);
		assert.deepEqual(calls, ["DELETE /api/graph/sources", "POST /api/graph/sources/trash/mut_batch/restore", "DELETE /api/graph/sources", "DELETE /api/graph/sources/trash/mut_batch"]);
	} finally {
		if (prior) Object.defineProperty(window, "confirm", prior); else Reflect.deleteProperty(window, "confirm");
	}
});
