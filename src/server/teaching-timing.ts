import type { CliDispatch } from "../agent/cli-sessions.ts";

export interface TeachingTiming {
	preflightMs?: number;
	compactionMs?: number;
	recallMs?: number;
	ttftMs?: number;
	ttltMs?: number;
	cli?: CliDispatch;
	predictPrep: "direct" | "reuse" | "not-ready" | "skipped";
}

const key = Symbol.for("lh.teaching-timing");
const shared = globalThis as typeof globalThis & { [key]?: TeachingTiming[] };
const timings = (shared[key] ??= []);

export function recordTeachingTiming(timing: TeachingTiming): void {
	timings.push({ ...timing });
	if (timings.length > 50) timings.shift();
}

export function recentTeachingTimings(): readonly TeachingTiming[] {
	return timings;
}
