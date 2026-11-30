import assert from "node:assert/strict";
import { it } from "node:test";
import { applyOrganizationAction, canMoveFolder, chainSourceDirectory, emptySourceOrganization, folderIsEmpty, parseOrganizationAction, parseSourceOrganization, placeImportedSource } from "../src/core/source-organization.ts";
import { sourceFileLabel } from "../src/core/source-label.ts";

let sequence = 0;
const fresh = () => ({ id: `folder_${++sequence}`, createdAt: "2026-10-30T00:00:00Z" });
const apply = (state: ReturnType<typeof emptySourceOrganization>, raw: unknown, ids = ["s1", "s2"]) => {
	const action = parseOrganizationAction(raw);
	assert.notEqual(action.action, "rename-source");
	return applyOrganizationAction(state, action as Exclude<typeof action, { action: "rename-source" }>, new Set(ids), fresh());
};

it("labels remove only the final extension, retaining spelling, punctuation and ordering prefixes", () => {
	for (const [path, label] of [["notes/09_chapter3normal.md", "09_chapter3normal"], ["My_Notes.v2.pdf", "My_Notes.v2"], ["x/a-b.txt", "a-b"], [".hidden", ".hidden"], ["README", "README"]]) assert.equal(sourceFileLabel(path!), label);
});

it("chains projection hides only explicitly marked practice sources without mutating source or organization data", () => {
	const state = placeImportedSource(emptySourceOrganization(), "practice", "A/practice.md", fresh);
	const sources = [
		{ id: "practice", kind: "chat" as const, chatKind: "practice" as const, label: "Practice", createdAt: "now" },
		{ id: "teach", kind: "chat" as const, chatKind: "teach" as const, label: "Teach", createdAt: "now" },
		{ id: "legacy", kind: "chat" as const, label: "Legacy teach", createdAt: "now" },
		{ id: "notes", kind: "notes" as const, label: "Notes", createdAt: "now" },
	];
	const directory = { organization: state, sources }, before = structuredClone(directory);
	const view = chainSourceDirectory(directory);
	assert.deepEqual(view.sources.map((s) => s.id), ["teach", "legacy", "notes"]);
	assert.equal(view.organization, state); assert.deepEqual(directory, before);
	assert.equal(folderIsEmpty(view.organization, state.folders[0]!.id, new Set(sources.map((s) => s.id))), false);
});

it("folder import builds only needed ancestors, distinguishing same basenames by source ID", () => {
	let state = placeImportedSource(emptySourceOrganization(), "s1", "Course/Week 1/notes.md", fresh);
	state = placeImportedSource(state, "s2", "Course/Week 2/notes.md", fresh);
	assert.deepEqual(state.folders.map((f) => f.importPath), ["Course", "Course/Week 1", "Course/Week 2"]);
	assert.notEqual(state.placements.s1?.folderId, state.placements.s2?.folderId);
	assert.equal(state.folders[1]?.parentId, state.folders[0]?.id);
	assert.deepEqual(parseSourceOrganization(state), state);
});

it("renames/moves preserve associations and re-import preserves individual names and placements", () => {
	let state = placeImportedSource(emptySourceOrganization(), "s1", "Course/Sub/a.md", fresh);
	const root = state.folders[0]!.id, sub = state.folders[1]!.id;
	state = apply(state, { action: "rename-folder", id: sub, name: "Renamed" });
	state = apply(state, { action: "move", kind: "folder", id: sub, parentId: null });
	state = apply(state, { action: "move", kind: "source", id: "s1", parentId: root });
	state.placements.s1!.name = "My title";
	assert.equal(placeImportedSource(state, "s1", "Course/Sub/a.md", fresh), state);
	state = placeImportedSource(state, "s2", "Course/Sub/b.md", fresh);
	assert.equal(state.placements.s2?.folderId, sub);
	assert.deepEqual(state.placements.s1, { folderId: root, name: "My title" });
	assert.equal(state.folders.find((f) => f.id === sub)?.name, "Renamed");
	assert.equal(state.folders.find((f) => f.id === sub)?.parentId, null);
});

it("reusing a moved subtree does not recreate unused deleted ancestors", () => {
	let state = placeImportedSource(emptySourceOrganization(), "s1", "Course/Sub/a.md", fresh);
	const root = state.folders[0]!.id, sub = state.folders[1]!.id;
	state = apply(state, { action: "move", kind: "folder", id: sub, parentId: null });
	state = applyOrganizationAction(state, { action: "delete-folder", id: root }, new Set(), fresh());
	state = applyOrganizationAction(state, { action: "purge-folder", id: root }, new Set(), fresh());
	state = placeImportedSource(state, "s2", "Course/Sub/b.md", fresh);
	assert.equal(state.folders.length, 1);
	assert.equal(state.placements.s2?.folderId, sub);
});

it("cycles and missing parents are refused; moving never changes a source key", () => {
	let state = placeImportedSource(emptySourceOrganization(), "s1", "A/B/C/a.md", fresh);
	const [a, b, c] = state.folders.map((f) => f.id);
	assert.equal(canMoveFolder(state, a!, c!), false);
	assert.equal(canMoveFolder(state, a!, a!), false);
	assert.throws(() => apply(state, { action: "move", kind: "folder", id: a, parentId: c }), /descendants/);
	assert.throws(() => apply(state, { action: "move", kind: "source", id: "s1", parentId: "missing" }), /no longer exists/);
	state = apply(state, { action: "move", kind: "source", id: "s1", parentId: b });
	assert.deepEqual(Object.keys(state.placements), ["s1"]);
});

it("a nonempty subtree can be marked and restored without losing placements", () => {
	const state = placeImportedSource(emptySourceOrganization(), "s1", "A/B/a.md", fresh);
	const [parent, child] = state.folders;
	assert.equal(folderIsEmpty(state, child!.id, new Set(["s1"])), false);
	const trashed = applyOrganizationAction(state, { action: "delete-folder", id: parent!.id }, new Set(["s1"]), fresh());
	assert.ok(trashed.folders.every((folder) => folder.trashedAt));
	assert.deepEqual(trashed.placements, state.placements);
	const restored = applyOrganizationAction(trashed, { action: "restore-folder", id: parent!.id }, new Set(["s1"]), fresh());
	assert.deepEqual(restored, state);
});

it("action validation rejects invalid shapes and trims names including a blank folder name", () => {
	for (const raw of [null, [], {}, { action: "create-folder", name: "x" }, { action: "move", kind: "node", id: "x", parentId: null }, { action: "rename-source", id: "x", name: 4 }]) assert.throws(() => parseOrganizationAction(raw));
	assert.deepEqual(parseOrganizationAction({ action: "create-folder", name: " ", parentId: null }), { action: "create-folder", name: "", parentId: null });
	assert.deepEqual(parseOrganizationAction({ action: "rename-source", id: "s1", name: "  New name  " }), { action: "rename-source", id: "s1", name: "New name" });
});

it("reads the recognizable entries of a newer organization and counts malformed rows and cycles", () => {
	const folder = (id: string, parentId: string | null) => ({ id, parentId, name: id, createdAt: "now" });
	const good = [folder("parent", null), folder("child", "parent")];
	const raw = {
		version: 2,
		folders: [good[1], folder("a", "b"), folder("b", "a"), { id: "bad", name: 42 }, good[0]],
		placements: { good: { folderId: "child" }, orphan: { folderId: "a" } },
	};
	assert.deepEqual(parseSourceOrganization(raw), {
		version: 2, folders: [good[1], good[0]], placements: { good: raw.placements.good }, unreadableCount: 4,
	});
});
