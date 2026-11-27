import type { GraphNode } from "./contracts/graph.ts";
import type { LhMessage } from "./native-messages.ts";
import type { ReviewEvent } from "./review.ts";

/** A later assistant passage anchored by extraction is teaching coverage.
 * Imported sources, practice passages and graph-context picks are not coverage. */
export function teachingTicketEvidence(nodes: readonly GraphNode[], chats: readonly { id: string; kind?: string; messages: LhMessage[] }[], events: readonly ReviewEvent[]) {
	const covered = new Map<string, number>(), byId = new Map(chats.map(chat => [chat.id, chat]));
	for (const node of nodes) for (const point of node.provenance) {
		const chat = byId.get(point.chatId);
		if (!chat || chat.kind === "practice") continue;
		const message = chat.messages.find(message => "id" in message && message.id === point.messageId);
		if (message?.role === "assistant" && typeof message.timestamp === "number") covered.set(node.id, Math.max(covered.get(node.id) ?? 0, message.timestamp));
	}
	for (const event of events) covered.set(event.nodeId, Math.max(covered.get(event.nodeId) ?? 0, event.at));
	return covered;
}
