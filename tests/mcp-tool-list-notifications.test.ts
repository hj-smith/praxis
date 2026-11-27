import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { ToolListNotifications } from "../mcp/tool-list-notifications.ts";

test("tool discovery: reconnect invalidates, changed sets notify only the matching identity", async t => {
	const notifications = new ToolListNotifications();
	const server = createServer((req, res) => notifications.subscribe(req.url!, ["read"], res));
	server.listen(0, "127.0.0.1"); await once(server, "listening");
	t.after(() => { notifications.close(); server.closeAllConnections(); server.close(); });
	const port = (server.address() as {port: number}).port;
	const a = await fetch(`http://127.0.0.1:${port}/a`), b = await fetch(`http://127.0.0.1:${port}/b`);
	assert.equal(a.headers.get("cache-control"), "no-store");
	const ar = a.body!.getReader(), br = b.body!.getReader();
	const decode = (v: Uint8Array | undefined) => new TextDecoder().decode(v);
	assert.match(decode((await ar.read()).value), /notifications\/tools\/list_changed/);
	assert.match(decode((await br.read()).value), /notifications\/tools\/list_changed/);
	notifications.observe("/a", ["read", "review"]);
	assert.match(decode((await ar.read()).value), /notifications\/tools\/list_changed/);
	// Closing proves B had no extra event queued; unchanged/reordered sets also emit none.
	notifications.observe("/a", ["review", "read"]);
	notifications.close();
	assert.equal((await ar.read()).done, true);
	assert.equal((await br.read()).done, true);
});
