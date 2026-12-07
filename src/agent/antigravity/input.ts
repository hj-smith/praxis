export const ANTIGRAVITY_INPUT_BUDGET = 175_000;
export const ANTIGRAVITY_INPUT_TOO_LONG = "Antigravity input exceeds 175000 UTF-8 bytes";

export function antigravityPrompt(systemPrompt: string, conversation: string): string {
	return [
		"You are running a Praxis learning session. Use the Praxis instructions and conversation below.",
		"Do not read global collaboration manuals, workspace instructions, or other local files. Use the learnharness MCP tools for Praxis actions, attachments and learner questions.",
		"[Praxis instructions]", systemPrompt,
		"[Praxis conversation]", conversation,
	].join("\n\n");
}

export function logAntigravityInput(purpose: string, model: string, prompt: string): number {
	const bytes = Buffer.byteLength(prompt, "utf8");
	const line = `[antigravity] input purpose=${purpose} model=${model} bytes=${bytes}`;
	if (bytes > ANTIGRAVITY_INPUT_BUDGET) console.warn(`${line} exceeds ${ANTIGRAVITY_INPUT_BUDGET} bytes`);
	else console.info(line);
	return bytes;
}
