import fs from "node:fs";
import path from "node:path";
import type { GraphNode } from "../../src/core/contracts/graph.ts";
import type { ChatRecord } from "../../src/core/contracts/chat.ts";

export function seedCompanionReview(root: string, count = 12, now = Date.now()) {
	fs.mkdirSync(path.join(root, "graph"), { recursive: true });
	fs.mkdirSync(path.join(root, "chats"), { recursive: true });
	const createdAt = new Date(now - 5 * 86400000).toISOString();
	const chats: ChatRecord[] = ["topic-a", "topic-b", "language"].map((id) => ({
		id, title: id, createdAt, updatedAt: createdAt, messages: [],
		...(id === "language" ? { language: { target: "en", native: "zh-CN" } } : {}),
	}));
	const nodes: GraphNode[] = Array.from({ length: count }, (_, i) => ({
		id: `n_review_${i}`, name: `Topic ${i}`, statement: `Expected answer ${i}: a unique proposition.`, aliases: [], createdAt,
		provenance: [{ chatId: i % 3 === 2 ? "language" : i % 3 === 1 ? "topic-b" : "topic-a", messageId: "explanation" }],
	}));
	fs.writeFileSync(path.join(root, "graph", "nodes.jsonl"), nodes.map((node) => JSON.stringify(node)).join("\n") + "\n");
	for (const chat of chats) fs.writeFileSync(path.join(root, "chats", `${chat.id}.json`), JSON.stringify(chat));
	return { nodes, chats };
}
