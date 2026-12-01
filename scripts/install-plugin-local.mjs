/** Copy a built community package into an explicit plugins directory.
 * Portable: Node built-ins only. Run the project's build before this helper.
 * The host, not this helper, decides app compatibility and plugin enablement. */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function packageFiles(directory) {
	return fs.readdirSync(directory).sort().flatMap(name => {
		const filename = path.join(directory, name);
		if (["data", "node_modules", ".git"].includes(name) || /^(?:\.env(?:\..*)?|auth\.json|.*-credentials\.json.*)$/.test(name)) throw Error(`Refusing non-distributable package entry: ${filename}`);
		return fs.statSync(filename).isDirectory() ? packageFiles(filename) : [filename];
	});
}
function manifest(dist) {
	const filename = path.join(dist, "manifest.json");
	const value = JSON.parse(fs.readFileSync(filename, "utf8"));
	if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.id)) throw Error("Invalid plugin manifest id");
	if (value.apiVersion !== 1) throw Error("Expected plugin apiVersion 1");
	if (typeof value.name !== "string" || !value.name.trim()) throw Error("Manifest name is required");
	for (const key of ["version", "minAppVersion"]) if (typeof value[key] !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value[key])) throw Error(`Manifest ${key} must be a numeric x.y.z version`);
	for (const key of ["description", "author"]) if (value[key] !== undefined && typeof value[key] !== "string") throw Error(`Manifest ${key} must be a string`);
	for (const [key, extension] of [["main", ".js"], ["backend", ".cjs"], ["styles", ".css"]]) {
		if (value[key] === undefined) continue;
		if (typeof value[key] !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value[key]) || !value[key].endsWith(extension)) throw Error(`Manifest ${key} must name a root ${extension} file`);
		if (!fs.statSync(path.join(dist, value[key])).isFile()) throw Error(`Expected a package file for ${key}`);
	}
	if (!value.main && !value.backend) throw Error("A plugin needs a main or backend entry");
	if (value.styles && !value.main) throw Error("styles requires a frontend main entry");
	return value;
}
function inside(parent, child) {
	const relative = path.relative(parent, child);
	return !relative || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}
function targetDist(dist) {
	// Replacing code must preserve any data already inside the installation.
	if (fs.lstatSync(path.join(dist, "data"), { throwIfNoEntry: false })) throw Error(`Refusing misplaced dist/data: ${dist}`);
	return fs.lstatSync(dist, { throwIfNoEntry: false }) !== undefined;
}

export function installPluginLocal({ project = process.cwd(), pluginsDirectory }) {
	if (typeof pluginsDirectory !== "string" || !pluginsDirectory.trim()) throw Error("An explicit plugins directory is required");
	const destinationRoot = fs.realpathSync(pluginsDirectory);
	const source = fs.realpathSync(path.join(project, "dist"));
	const entries = packageFiles(source);
	const pkg = manifest(source);
	const requestedDist = path.join(destinationRoot, pkg.id, "dist");
	const destination = fs.existsSync(requestedDist) ? fs.realpathSync(requestedDist) : requestedDist;
	if (source === destination) return { id: pkg.id, directory: requestedDist, copied: false };
	if (inside(source, destination) || inside(destination, source)) throw Error("Refusing overlapping source and destination dist directories");
	targetDist(destination);
	fs.mkdirSync(path.dirname(destination), { recursive: true });
	const stage = fs.mkdtempSync(path.join(path.dirname(destination), ".install-"));
	const next = path.join(stage, "next"), previous = path.join(stage, "previous");
	let movedOld = false, installed = false, keepBackup = false;
	try {
		fs.mkdirSync(next);
		for (const filename of entries) {
			const output = path.join(next, path.relative(source, filename));
			fs.mkdirSync(path.dirname(output), { recursive: true });
			fs.copyFileSync(filename, output);
		}
		if (targetDist(destination)) { fs.renameSync(destination, previous); movedOld = true; }
		fs.renameSync(next, destination);
		installed = true;
		return { id: pkg.id, directory: requestedDist, copied: true };
	} catch (error) {
		if (movedOld && !installed) {
			try { fs.renameSync(previous, destination); }
			catch (rollbackError) {
				keepBackup = true;
				throw new Error(`Installation failed and rollback failed. Previous dist preserved at ${previous}: ${rollbackError.message}`, { cause: error });
			}
		}
		throw error;
	} finally {
		if (!keepBackup) fs.rmSync(stage, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	try {
		if (process.argv.length !== 3 || !process.argv[2].trim()) throw Error('Usage: node scripts/install-plugin-local.mjs "<plugins-directory>" (run after building)');
		const result = installPluginLocal({ pluginsDirectory: process.argv[2] });
		console.log(`[plugin-install] ${result.copied ? "Installed" : "Already built in place"}: ${result.directory}`);
		console.log("Refresh Community plugins and enable new plugins. Restart LearnHarness to load changes to already-loaded code.");
	} catch (error) { console.error("[plugin-install]", error.message); process.exitCode = 1; }
}
