/** Build the complete offline authoring skill. No runtime/plugin discovery or learner data. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { crc32 } from "node:zlib";
import { createHash } from "node:crypto";

export const AUTHORING_DOCS = [
	"plugin-authoring.md", "plugin-architecture.md", "plugin-question-contract.md",
	"plugin-problem-contract.md", "plugin-session-extension-contract.md", "plugin-tree-contract.md",
	"plugin-view-context.md", "dialog-overlay-contract.md", "plugin-examples.md",
];
export const AUTHORING_EXAMPLES = ["hello-plugin", "managed-agent", "teaching-extension"];
export const AUTHORING_PROJECTS = ["flashcards", "coding-questions", "drawing-pad", "rich-code-blocks", "ui-showcase"];
const PROJECT_FILES = [".gitignore", "README.md", "LICENSE", "THIRD-PARTY.md", "FSRS-LICENSE.txt", "manifest.json", "package.json", "package-lock.json", "tsconfig.json"];
const PROJECT_DIRECTORIES = ["src", "scripts", "tests", "licenses"];
export const AUTHORING_ZIP = "learnharness-plugins.zip";

function files(directory, prefix = "") {
	return fs.readdirSync(directory).sort((a, b) => a.localeCompare(b, "en")).flatMap(name => {
		const relative = prefix + name, filename = path.join(directory, name);
		if (fs.statSync(filename).isDirectory()) {
			if (["data", "node_modules", ".git"].includes(name)) throw Error(`Refusing non-authoring directory: ${filename}`);
			return files(filename, relative + "/");
		}
		if (/^(?:\.env(?:\..*)?|auth\.json|.*-credentials\.json.*)$/.test(name)) throw Error(`Refusing non-authoring file: ${filename}`);
		return [{ name: relative, data: fs.readFileSync(filename) }];
	});
}

/** Deterministic ZIP32, stored entries: the offline kit contains documentation and canonical source references.
 * Fixed DOS date, UTF-8 names and regular-file attributes; no platform zip executable. */
export function createAuthoringZip(entries) {
	if (entries.length > 65535) throw Error("Too many authoring ZIP entries");
	const local = [], central = [], names = new Set();
	let offset = 0;
	for (const { name, data } of entries) {
		if (!name.startsWith("learnharness-plugins/") || name.includes("\\") || name.split("/").some(part => !part || part === "." || part === "..") || names.has(name)) throw Error(`Invalid authoring ZIP path: ${name}`);
		names.add(name);
		const filename = Buffer.from(name), bytes = Buffer.from(data);
		if (filename.length > 65535 || bytes.length >= 0xffffffff || offset >= 0xffffffff) throw Error("Authoring ZIP32 limit exceeded");
		const checksum = crc32(bytes);
		const header = Buffer.alloc(30);
		header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6);
		header.writeUInt16LE(33, 12); // 1980-01-01, 00:00:00
		header.writeUInt32LE(checksum, 14); header.writeUInt32LE(bytes.length, 18); header.writeUInt32LE(bytes.length, 22); header.writeUInt16LE(filename.length, 26);
		local.push(header, filename, bytes);
		const record = Buffer.alloc(46);
		record.writeUInt32LE(0x02014b50, 0); record.writeUInt16LE(0x314, 4); record.writeUInt16LE(20, 6); record.writeUInt16LE(0x800, 8); record.writeUInt16LE(33, 14);
		record.writeUInt32LE(checksum, 16); record.writeUInt32LE(bytes.length, 20); record.writeUInt32LE(bytes.length, 24); record.writeUInt16LE(filename.length, 28);
		record.writeUInt32LE(0o100644 * 65536, 38); record.writeUInt32LE(offset, 42);
		central.push(record, filename);
		offset += header.length + filename.length + bytes.length;
	}
	const directory = Buffer.concat(central), end = Buffer.alloc(22);
	if (offset + directory.length >= 0xffffffff) throw Error("Authoring ZIP32 limit exceeded");
	end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
	return Buffer.concat([...local, directory, end]);
}

function authoringInputs(root) {
	const entries = [];
	const file = (source, name = source) => entries.push({ name, data: fs.readFileSync(path.join(root, source)) });
	const directory = (source) => entries.push(...files(path.join(root, source), `${source}/`));
	file("LICENSE");
	file("scripts/install-plugin-local.mjs", "tools/install-plugin-local.mjs");
	file("skills/learnharness-plugins/README.md", "README.md");
	file("skills/learnharness-plugins/SKILL.md", "SKILL.md");
	for (const doc of AUTHORING_DOCS) file(`docs/${doc}`);
	for (const id of AUTHORING_EXAMPLES) {
		file(`examples/plugins/${id}/README.md`);
		directory(`examples/plugins/${id}/dist`);
	}
	for (const id of AUTHORING_PROJECTS) {
		const project = `plugins/${id}`;
		for (const filename of PROJECT_FILES) {
			const source = `${project}/${filename}`;
			if (fs.existsSync(path.join(root, source))) file(source);
		}
		for (const dirname of PROJECT_DIRECTORIES) {
			const source = `${project}/${dirname}`;
			if (fs.existsSync(path.join(root, source))) directory(source);
		}
	}
	return entries;
}

function fingerprint(root, inputs, typeSources) {
	const hash = createHash("sha256");
	const add = (name, data) => { hash.update(JSON.stringify([name, data?.length ?? -1])); if (data) hash.update(data); };
	for (const { name, data } of inputs) add(name, data);
	add("authoring recipe", fs.readFileSync(new URL(import.meta.url)));
	for (const name of ["package.json", "package-lock.json", "scripts/build-plugin-types.mjs", "scripts/build-plugin-api-reference.mjs", ...typeSources]) {
		const file = path.join(root, name);
		add(name, fs.existsSync(file) ? fs.readFileSync(file) : undefined);
	}
	return hash.digest("hex");
}

function previousFingerprint(file) {
	try { return JSON.parse(fs.readFileSync(file, "utf8")); }
	catch (error) { if (error.code === "ENOENT" || error instanceof SyntaxError) return null; throw error; }
}

export function buildPluginAuthoring({ root = path.resolve(import.meta.dirname, ".."), standalone = false, ifChanged = false } = {}) {
	const base = standalone ? path.join(root, ".next", "standalone") : root;
	const directory = path.join(base, standalone ? "plugin-authoring" : "dist/plugin-authoring");
	const publicDirectory = path.join(base, "public", "plugin-authoring");
	const output = path.join(publicDirectory, AUTHORING_ZIP);
	const fingerprintFile = `${output}.sha256.json`;
	const inputs = authoringInputs(root);
	if (ifChanged && fs.existsSync(output)) {
		const previous = previousFingerprint(fingerprintFile);
		if (previous && fingerprint(root, inputs, previous.typeSources) === previous.hash) {
			console.log("[plugin-authoring] up to date:", output);
			return { directory, archive: output, skipped: true };
		}
	}
	const app = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
	if (!/^\d+\.\d+\.\d+$/.test(app.version)) throw Error("Authoring requires a numeric app version");
	const stage = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lh-authoring-")));
	try {
		for (const { name, data } of inputs) {
			const destination = path.join(stage, name);
			fs.mkdirSync(path.dirname(destination), { recursive: true });
			fs.writeFileSync(destination, data);
		}
		for (const id of AUTHORING_EXAMPLES) {
			const manifestPath = path.join(stage, "examples", "plugins", id, "dist", "manifest.json");
			const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
			if (manifest.id !== id || manifest.apiVersion !== 1) throw Error(`Invalid authoring example: ${id}`);
			manifest.minAppVersion = app.version;
			fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, "\t") + "\n");
		}
		const skillPath = path.join(stage, "SKILL.md");
		const skill = fs.readFileSync(skillPath, "utf8").replaceAll("../../docs/", "./docs/").replaceAll("../../examples/", "./examples/");
		fs.writeFileSync(skillPath, skill);
		const types = spawnSync(process.execPath, [path.join(root, "scripts", "build-plugin-types.mjs"), path.join(stage, "types")], { cwd: root, stdio: "inherit" });
		if (types.error || types.status !== 0) throw Error(`Authoring API declaration emission failed: ${types.error ?? types.status}`);
		const reference = spawnSync(process.execPath, [path.join(root, "scripts", "build-plugin-api-reference.mjs"), path.join(stage, "types"), path.join(stage, "docs", "plugin-api")], { cwd: root, stdio: "inherit" });
		if (reference.error || reference.status !== 0) throw Error(`Authoring API reference generation failed: ${reference.error ?? reference.status}`);
		const sdk = JSON.parse(fs.readFileSync(path.join(stage, "types", "package.json"), "utf8"));
		const metadata = { appVersion: app.version, pluginApiVersion: 1, sdkVersion: sdk.version };
		fs.writeFileSync(path.join(stage, "bundle.json"), JSON.stringify(metadata, null, "\t") + "\n");
		const entries = files(stage).map(entry => ({ ...entry, name: "learnharness-plugins/" + entry.name }));
		const archive = createAuthoringZip(entries);
		fs.rmSync(directory, { recursive: true, force: true }); fs.mkdirSync(directory, { recursive: true });
		fs.cpSync(stage, directory, { recursive: true });
		fs.mkdirSync(publicDirectory, { recursive: true });
		// The SDK emits the transitive local sources it consumes. Track those inputs too.
		const typeSources = entries.filter(({ name }) => name.startsWith("learnharness-plugins/types/src/") && /\.d\.[cm]?ts$/.test(name))
			.flatMap(({ name }) => {
				const source = name.slice("learnharness-plugins/types/".length).replace(/\.d\./, ".");
				return [source, `${source}x`].filter(file => fs.existsSync(path.join(root, file)));
			});
		fs.writeFileSync(output, archive);
		fs.writeFileSync(fingerprintFile, JSON.stringify({ hash: fingerprint(root, inputs, typeSources), typeSources }) + "\n");
		console.log("[plugin-authoring] complete skill ready:", output);
		return { directory, archive: output, skipped: false, metadata, entries: entries.length };
	} finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	if (process.argv.slice(2).some(argument => !["--standalone", "--if-changed"].includes(argument))) throw Error("Usage: node scripts/build-plugin-authoring.mjs [--standalone] [--if-changed]");
	buildPluginAuthoring({ standalone: process.argv.includes("--standalone"), ifChanged: process.argv.includes("--if-changed") });
}
