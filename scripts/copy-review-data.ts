/** Copy only learning records, never root credentials, environment files, keys or links. */
import fs from "node:fs";
import path from "node:path";

export function copyReviewData(source: string, destination: string) {
	const sourceRoot = fs.realpathSync(source), targetRoot = path.resolve(destination);
	if (targetRoot === sourceRoot || targetRoot.startsWith(sourceRoot + path.sep)) throw new Error("Benchmark destination must be separate from real data");
	const counts = { files: 0, bytes: 0, chats: 0 };
	const forbidden = /(?:token|provider|login|auth|secret|credential|key)|^\.env/i;
	function copy(relative: string) {
		if (forbidden.test(path.basename(relative))) return;
		const from = path.join(sourceRoot, relative), to = path.resolve(targetRoot, relative);
		if (!to.startsWith(targetRoot + path.sep)) throw new Error("Invalid benchmark copy path");
		let info: fs.Stats;
		try { info = fs.lstatSync(from); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
		if (!info.isFile() || info.isSymbolicLink()) return;
		if (!fs.realpathSync(from).startsWith(sourceRoot + path.sep)) return;
		fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to);
		counts.files++; counts.bytes += info.size;
		if (path.dirname(relative) === "chats") counts.chats++;
	}
	function directory(relative: string) {
		const from = path.join(sourceRoot, relative);
		if (!fs.existsSync(from) || fs.lstatSync(from).isSymbolicLink()) return;
		for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
			if (entry.isFile() && !entry.isSymbolicLink() && /^[A-Za-z0-9_.-]+\.jsonl?$/.test(entry.name)) copy(path.join(relative, entry.name));
		}
	}
	for (const folder of ["chats", "graph", "review/items", "review/queues"]) directory(folder);
	for (const file of ["profile.json", "review/events.json", "recall/index.json"]) copy(file);
	return counts;
}
