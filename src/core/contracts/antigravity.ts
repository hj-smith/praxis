export const ANTIGRAVITY_PROVIDER = "antigravity";

export type AntigravityStatus =
	| { state: "not-found" | "not-signed-in" | "check-failed" }
	| { state: "ready"; models: { id: string; label: string }[] };
