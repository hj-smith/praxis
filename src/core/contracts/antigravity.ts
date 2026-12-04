export const ANTIGRAVITY_PROVIDER = "antigravity";

export type AntigravityStatus =
	| { state: "not-found" | "not-signed-in" }
	| { state: "check-failed"; error?: string }
	| { state: "ready"; models: { id: string; label: string }[] };
