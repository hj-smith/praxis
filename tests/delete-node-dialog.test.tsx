import assert from "node:assert/strict";
import { test } from "node:test";
import { deleteGraphSelection } from "../components/delete-node-dialog.tsx";

test("deletes multiple selections directly and removes folders through their existing callback", async (t) => {
	const operations: string[] = [];
	t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		assert.equal(init?.method, "DELETE");
		operations.push(String(input));
		return Response.json({ graphRevision: operations.length });
	});
	await deleteGraphSelection({
		nodeIds: ["A", "arg_ab", "B"], folderIds: ["folder"],
		onRemoveFolder: async (id) => { operations.push(id); },
		onFoldersDeleted: (ids) => assert.deepEqual(ids, ["folder"]),
		onDeleted: (ids, revision) => { assert.deepEqual(ids, ["arg_ab", "A", "B"]); assert.equal(revision, 3); },
	});
	assert.deepEqual(operations, ["/api/graph/nodes/arg_ab", "/api/graph/nodes/A", "/api/graph/nodes/B", "folder"]);
});

test("on a failed batch, refreshes the entries actually deleted and reports the failure", async (t) => {
	t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => String(input).endsWith("/B")
		? Response.json({ error: "No such node" }, { status: 404 })
		: Response.json({ graphRevision: 1 }));
	const deleted: string[] = [];
	await assert.rejects(deleteGraphSelection({ nodeIds: ["A", "B"], onDeleted: (ids) => deleted.push(...ids) }), /No such node/);
	assert.deepEqual(deleted, ["A"]);
});
