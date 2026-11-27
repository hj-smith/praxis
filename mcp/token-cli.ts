import { readTokens, tokenPaths, TokenStore, type Scope } from "./token-store";

async function main() {
	const args = process.argv.slice(2).filter((a) => a !== "--");
	const command = args.shift();
	const options = new Map<string, string>();
	while (args.length) {
		const key = args.shift()!; const value = args.shift();
		if (!["--name", "--scope", "--expires-at"].includes(key) || !value || options.has(key)) throw new Error("Invalid options");
		options.set(key, value);
	}
	const paths = tokenPaths(); const store = new TokenStore(paths.store, paths.legacy, true);
	if (command === "create") {
		const token = await store.create(options.get("--name") ?? "", options.get("--scope") as Scope, options.get("--expires-at"));
		process.stdout.write(token + "\n"); // The sole plaintext output; never stderr or a file.
	} else if (command === "list") {
		const records = await readTokens(paths.store);
		process.stdout.write(JSON.stringify(records.map(({ name, scope, created_at, expires_at, disabled }) => ({ name, scope, created_at, expires_at, disabled })), null, 2) + "\n");
	} else if (command === "disable" || command === "delete") await store.change(options.get("--name") ?? "", command);
	else throw new Error("Usage: mcp:token -- create --name NAME --scope read|review|full [--expires-at ISO] | list | disable/delete --name NAME");
}
main().catch((error: unknown) => { process.stderr.write(`Token command failed: ${error instanceof Error ? error.message : "Unknown error"}\n`); process.exitCode = 1; });
