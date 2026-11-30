import assert from "node:assert/strict";
import { test } from "node:test";
import { stores } from "../src/server/stores.ts";
import { PATCH, PUT, DELETE } from "../app/api/chats/[id]/route.ts";
import { GET } from "../app/api/chats/route.ts";

const move = (id: string, action: string) => PATCH(new Request(`http://localhost/api/chats/${id}`, {
 method: "PATCH", body: JSON.stringify({ action }),
}), { params: Promise.resolve({ id }) });

test("PATCH and PUT can clear a session title without reordering it", async () => {
 const chat = stores.chatStore.createChat("A title to clear");
 const url = `http://localhost/api/chats/${chat.id}`;
 const ctx = { params: Promise.resolve({ id: chat.id }) };
 const rename = (method: "PUT" | "PATCH", title: string) => (method === "PUT" ? PUT : PATCH)(new Request(url, {
  method, body: JSON.stringify({ title }),
 }), ctx);
 for (const method of ["PATCH", "PUT"] as const) {
  await rename("PUT", "Restored title");
  const response = await rename(method, "");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { title: "" });
  assert.equal(stores.chatStore.getChat(chat.id)?.title, "");
  assert.equal(stores.chatStore.getChat(chat.id)?.updatedAt, chat.updatedAt);
 }
});

test("archive and trash are reversible, preserve content and graph, and permanent delete keeps existing modes", async () => {
 const chat = stores.chatStore.createChat("Lifecycle fixture");
 stores.chatStore.renameChat(chat.id, "Lifecycle fixture");
 stores.chatStore.saveMessages(chat.id, [{id:"fixture-message",role:"assistant",content:[{type:"text",text:"A lesson worth keeping."}],timestamp:1}] as never);
 const original = stores.chatStore.getChat(chat.id)!;
 stores.graphStore.appendNode({id:"lifecycle-fixture-node",name:"Kept concept",aliases:[],statement:"A retained statement",createdAt:"2026-11-13",provenance:[{chatId:chat.id,messageId:"fixture-message"}]});
 const graph = stores.graphStore.readNodes();
 const listed = async (all = false) => (await (await GET(new Request(`http://localhost/api/chats${all ? "?scope=all" : ""}`))).json()).chats as {id:string}[];
 assert.ok((await listed()).some(c=>c.id===chat.id));
 assert.equal((await move(chat.id,"archive")).status,200);
 assert.ok(!(await listed()).some(c=>c.id===chat.id));
 assert.ok((await listed(true)).some(c=>c.id===chat.id));
 const archivedAt = stores.chatStore.getChat(chat.id)!.archivedAt;
 await move(chat.id,"trash");
 assert.ok(stores.chatStore.getChat(chat.id)!.trashedAt);
 await move(chat.id,"restore");
 assert.equal(stores.chatStore.getChat(chat.id)!.archivedAt,archivedAt);
 await move(chat.id,"unarchive");
 assert.deepEqual(stores.chatStore.getChat(chat.id),original);
 assert.deepEqual(stores.graphStore.readNodes(),graph);
 await move(chat.id,"trash");
 const removed = await DELETE(new Request(`http://localhost/api/chats/${chat.id}?mode=preserve-graph`,{method:"DELETE"}),{params:Promise.resolve({id:chat.id})});
 assert.equal(removed.status,200);
 assert.equal(stores.chatStore.getChat(chat.id),null);
 assert.deepEqual(stores.graphStore.readNodes(),graph);
});
