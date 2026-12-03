import { ANTIGRAVITY_PROVIDER } from "./antigravity.ts";
import { CLAUDE_CODE_PROVIDER } from "./claude-code.ts";

export function isExternalCliProvider(provider: string): boolean {
	return provider === CLAUDE_CODE_PROVIDER || provider === ANTIGRAVITY_PROVIDER;
}
