import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const lines = [];
for await (const part of process.stdin) lines.push(part);
const request = JSON.parse(Buffer.concat(lines).toString("utf8"));
assert.equal(request.event, "user");
assert.match(request.message.content, /\[Praxis instructions\][\s\S]*Use examples.[\s\S]*\[Praxis conversation\][\s\S]*Explain speed/);
const config = JSON.parse(readFileSync(".agents/mcp_config.json", "utf8")).mcpServers.learnharness;
assert.deepEqual(JSON.parse(readFileSync("settings.json", "utf8")).permissions.allow, ["mcp(learnharness/*)"]);
const emit = (event) => console.log(JSON.stringify(event));
const text = (text_delta) => emit({ event: "step_update", step_update: { step_type: "agent_response", text_delta } });
const auth = new StreamableHTTPClientTransport(new URL(config.serverUrl), { requestInit: { headers: config.headers } });
const client = new Client({ name: "fake-agy", version: "1" });
emit({ event: "init" });
await client.connect(auth);
try {
	assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ["lookup"]);
	text("Before tools.");
	for (const query of ["one", "two"]) {
		const reply = await client.callTool({ name: "lookup", arguments: { query } });
		assert.deepEqual(reply.content, [{ type: "text", text: query.toUpperCase() }]);
	}
	text("Final ");
	text("answer.");
	emit({ event: "result", result: { status: "SUCCESS", response: "Final answer.", usage: { input_tokens: 10, output_tokens: 4, cache_read_tokens: 3 } } });
} finally {
	await client.close();
}
