import { readTokens, tokenId, tokenPaths, TokenStore, type Scope } from "./token-store";

async function main() {
	const args = process.argv.slice(2).filter((a) => a !== "--");
	const command = args.shift();
	const options = new Map<string, string>();
	while (args.length) {
		const key = args.shift()!; const value = args.shift();
		if (!["--name", "--scope", "--expires-at", "--id"].includes(key) || !value || options.has(key)) throw new Error("Invalid options");
		options.set(key, value);
	}
	const paths = tokenPaths(); const store = new TokenStore(paths.store, paths.legacy, true);
	if (command === "create") {
		const token = await store.create(options.get("--name") ?? "", options.get("--scope") as Scope, options.get("--expires-at"));
		process.stdout.write(token + "\n"); // The sole plaintext output; never stderr or a file.
	} else if (command === "list") {
		const records = await readTokens(paths.store);
		process.stdout.write(JSON.stringify(records.map(record => ({ id: tokenId(record), name: record.name, scope: record.scope, created_at: record.created_at, expires_at: record.expires_at, disabled: record.disabled })), null, 2) + "\n");
	} else if (command === "disable" || command === "delete") {
		const id = options.get("--id");
		await store.change(id ? { id } : options.get("--name") ?? "", command);
	} else throw new Error("Usage: mcp:token -- create --name NAME --scope read|review|full [--expires-at ISO] | list | disable/delete --id ID (or --name NAME for a unique name)");
}
main().catch((error: unknown) => { process.stderr.write(`Token command failed: ${error instanceof Error ? error.message : "Unknown error"}\n`); process.exitCode = 1; });
