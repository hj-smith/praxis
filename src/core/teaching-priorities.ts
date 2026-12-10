import type { TeachingTicket } from "./capture.ts";
import type { GraphNode } from "./contracts/graph.ts";
import type { ReviewSnapshot, ReviewItem } from "./review.ts";

export function activeTeachingPropositions(tickets: readonly TeachingTicket[]) {
	return new Set(tickets.filter(ticket => !ticket.status || ticket.status === "open")
		.flatMap(ticket => ticket.prop_ids.filter(id => !ticket.resolved_prop_ids?.includes(id))));
}

/** Tickets change teaching routing, never manufacture a graded review event. */
export function applyTeachingTickets(snapshot: ReviewSnapshot, tickets: TeachingTicket[], nodes: GraphNode[]): ReviewSnapshot {
	const ids = activeTeachingPropositions(tickets);
	const scheduled = snapshot.scheduled.map(item => ids.has(item.id) ? { ...item, routing: "teaching" as const } : item);
	for (const node of nodes) {
		if (!ids.has(node.id) || scheduled.some(item => item.id === node.id)) continue;
		scheduled.push({ id: node.id, name: node.name, statement: node.statement, state: "new", routing: "teaching",
			due: snapshot.now, reps: 0, lapses: 0, stability: 0 });
	}
	const keep = (item: ReviewItem) => !ids.has(item.id);
	const dueReviews = snapshot.dueReviews.filter(keep), dueNew = snapshot.dueNew.filter(keep);
	const groups = snapshot.groups.map(group => ({ ...group, picks: group.picks.filter(keep),
		due: group.due - [...snapshot.dueReviews, ...snapshot.dueNew].filter(item => ids.has(item.id) && (item.language === undefined ? "knowledge" : `lang:${item.language.target}`) === group.key).length }));
	return { ...snapshot, scheduled, needsTeaching: scheduled.filter(item => item.routing === "teaching"),
		dueReviews, dueNew, groups, sessionPicks: groups.find(group => group.picks.length > 0)?.picks ?? [],
		stats: { ...snapshot.stats, scheduled: scheduled.length } };
}
