/**
 * build-server.mjs — curate the Electron shell's server payload.
 *
 * `next build` (output: "standalone") produces .next/standalone/ with
 * server.js + the traced node_modules subset, but leaves two pieces
 * outside that the docs require us to copy: public/ and .next/static/.
 * This script finishes the job and sanity-checks the result — including
 * the exclusion that keeps the repo's real data/ OUT of the bundle
 * (see next.config.ts outputFileTracingExcludes). Keep the traced runtime
 * dependencies and runtime assets, and drop checkout artifacts accidentally
 * copied by the tracer.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { validateCorePackages } from "./build-core-plugins.mjs";
import { buildPluginAuthoring } from "./build-plugin-authoring.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const STANDALONE = path.join(ROOT, ".next", "standalone");

const copyTree = (from, to) => {
	fs.cpSync(from, to, { recursive: true });
};

const exists = (p) => fs.existsSync(p);

if (!exists(path.join(STANDALONE, "server.js"))) {
	console.error("[build-server] .next/standalone/server.js missing — run `next build` first (output: 'standalone').");
	process.exit(1);
}

// 1) Static assets: public/ → standalone/public, .next/static → standalone/.next/static
const staticFrom = path.join(ROOT, ".next", "static");
const staticTo = path.join(STANDALONE, ".next", "static");
if (!exists(staticFrom)) {
	console.error("[build-server] .next/static missing — the build looks incomplete.");
	process.exit(1);
}
copyTree(staticFrom, staticTo);
if (exists(path.join(ROOT, "public"))) {
	copyTree(path.join(ROOT, "public"), path.join(STANDALONE, "public"));
}

// 2) Safety: the repo's real data/ must NEVER ride along in the bundle.
const leakedData = path.join(STANDALONE, "data");
if (exists(leakedData)) {
	console.error("[build-server] REFUSING: standalone contains a data/ directory — repo session data would ship in the app.");
	console.error("             Check outputFileTracingExcludes in next.config.ts.");
	process.exit(1);
}

// 2b) Safety: the repo's dev SECRETS must never ride along either — the
// same trace sweep that catches data/ shipped the repo-root auth.json
// (the DEV BYOK key store, 0600) byte-identical into the DMG (caught in
// the 2026-10-08 payload audit; excluded in next.config.ts — this guard
// makes a regression loud instead of silent).
const subscriptionSecrets = fs.readdirSync(STANDALONE).filter((name) => /^(chatgpt|github-copilot|xai)-credentials\.json/.test(name));
for (const secret of ["auth.json", ...subscriptionSecrets, ".env", ".env.local"]) {
	if (exists(path.join(STANDALONE, secret))) {
		console.error(`[build-server] REFUSING: standalone contains ${secret} — dev secrets would ship in the app.`);
		console.error("             Check outputFileTracingExcludes in next.config.ts.");
		process.exit(1);
	}
}

// Dynamic filesystem access may trace the entire checkout, including worktree
// metadata and tests. Curate the standalone root, leaving dependency trees
// intact: packages use their own dist/ and data/ at runtime.
const payloadEntries = new Set([
	".next", "core-plugins.json", "LICENSE", "NOTICE", "node_modules",
	"package.json", "public", "resources", "server.js", "skills", "src",
]);
const buildOnly = fs.readdirSync(STANDALONE).filter(name => !payloadEntries.has(name));
for (const extra of [...buildOnly, path.join("node_modules", "electron")]) {
	const target = path.join(STANDALONE, extra);
	if (exists(target)) {
		fs.rmSync(target, { recursive: true, force: true });
		console.log(`[build-server] removed build-only payload: ${extra}`);
	}
}

// Next embeds the build root in both copies of its config. These fields are
// used during tracing and compilation. The generated server already chdirs
// into its own directory and uses that directory as its runtime root.
function removeBuildRoots(config) {
	delete config.outputFileTracingRoot;
	delete config.repoRoot;
	if (config.turbopack) delete config.turbopack.root;
}
const entryPath = path.join(STANDALONE, "server.js");
const entry = fs.readFileSync(entryPath, "utf8");
const configLine = /^const nextConfig = (\{.*\})\r?$/m;
if (!configLine.test(entry)) throw new Error("[build-server] Cannot find Next's serialized standalone config.");
// electron-builder turns Windows directory links into absolute junctions.
// Resolve Next's aliases from the original package locations instead, so
// nested dependencies and the identities of the modules stay intact.
const aliasModules = path.join(STANDALONE, ".next", "node_modules");
const packageAliases = {};
const aliasPaths = [];
if (process.platform === "win32" && exists(aliasModules)) {
	const payloadRoot = fs.realpathSync(STANDALONE) + path.sep;
	for (const match of fs.readdirSync(aliasModules, { recursive: true, withFileTypes: true })) {
		if (!match.isSymbolicLink()) continue;
		const alias = path.join(match.parentPath, match.name);
		const target = fs.realpathSync(alias);
		if (!target.startsWith(payloadRoot) || !fs.statSync(target).isDirectory()) {
			throw new Error(`[build-server] Invalid standalone package alias: ${match.name}`);
		}
		const targetParts = path.relative(STANDALONE, target).split(path.sep);
		const modulesIndex = targetParts.lastIndexOf("node_modules");
		if (modulesIndex < 0) throw new Error(`[build-server] Alias target is outside node_modules: ${match.name}`);
		const name = targetParts.slice(modulesIndex + 1).join("/");
		const parentPath = targetParts.slice(0, modulesIndex).join("/");
		packageAliases[path.relative(aliasModules, alias).split(path.sep).join("/")] = [name, parentPath];
		aliasPaths.push(alias);
	}
}
const aliasResolver = Object.keys(packageAliases).length ? `
const packageAliases = new Map(Object.entries(${JSON.stringify(packageAliases)}));
const { pathToFileURL: aliasFileURL } = require("node:url");
require("node:module").registerHooks({
  resolve(specifier, context, nextResolve) {
    const parts = specifier.split("/");
    const nameLength = specifier.startsWith("@") ? 2 : 1;
    const alias = packageAliases.get(parts.slice(0, nameLength).join("/"));
    if (!alias) return nextResolve(specifier, context);
    const [name, parentPath] = alias;
    const request = [name, ...parts.slice(nameLength)].join("/");
    const parentURL = aliasFileURL(path.join(__dirname, parentPath, "package.json")).href;
    return nextResolve(request, { ...context, parentURL });
  }
});
` : "";
fs.writeFileSync(entryPath, entry.replace(configLine, (_line, json) => {
	const config = JSON.parse(json);
	removeBuildRoots(config);
	return `${aliasResolver}const nextConfig = ${JSON.stringify(config)}`;
}));
for (const alias of aliasPaths) fs.unlinkSync(alias);

const manifestPath = path.join(STANDALONE, ".next", "required-server-files.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
removeBuildRoots(manifest.config);
manifest.appDir = manifest.relativeAppDir || ".";
fs.writeFileSync(manifestPath, JSON.stringify(manifest));

// Assemble plugin assets only after refusing unsafe traced data/credentials.
// Runtime native plugin loader is deliberately outside Next's module graph.
// Copy it explicitly: external plugin entries must be loaded by native Node,
// not interpreted as build-time imports by webpack/Turbopack.
copyTree(path.join(ROOT, "scripts", "plugin-loader.cjs"), path.join(STANDALONE, "scripts", "plugin-loader.cjs"));
try {
	const core = path.join(ROOT, "core-plugins"), packagedCore = path.join(STANDALONE, "core-plugins");
	validateCorePackages(ROOT, core);
	copyTree(core, packagedCore);
	validateCorePackages(ROOT, packagedCore);
} catch (error) {
	console.error("[build-server] REFUSING: Core plugin payload is missing or unsafe. Run npm run plugins:build-core.", error);
	process.exit(1);
}

// Reassemble from current source, never reuse a potentially stale dev download.
// Ship the complete portable skill plus its static ZIP; no application toolchain.
buildPluginAuthoring({ root: ROOT, standalone: true });

// 2c) Slim standalone payload: remove build-time traces, source maps, type
// declarations, dev/test/doc leftovers, unused pdfjs viewer/min duplicates,
// and compiled-away .ts sources under standalone/src (keeping prompts & workers).
function pruneStandalonePayload(standaloneDir) {
	let removedFiles = 0;
	let savedBytes = 0;
	const dropFile = (target) => {
		try {
			const st = fs.lstatSync(target);
			if (st.isFile() || st.isSymbolicLink()) {
				savedBytes += st.isFile() ? st.size : 0;
				fs.unlinkSync(target);
				removedFiles++;
			}
		} catch { /* ignore */ }
	};
	const dropTree = (target) => {
		if (!exists(target)) return;
		const stack = [target];
		while (stack.length) {
			const cur = stack.pop();
			const st = fs.lstatSync(cur);
			if (st.isDirectory() && !st.isSymbolicLink()) {
				for (const name of fs.readdirSync(cur)) stack.push(path.join(cur, name));
			} else if (st.isFile()) {
				savedBytes += st.size;
				removedFiles++;
			}
		}
		fs.rmSync(target, { recursive: true, force: true });
	};
	const walkAndPrune = (dir, shouldDropFile, shouldDropDir) => {
		if (!exists(dir)) return;
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) {
				if (shouldDropDir?.(entry.name, full)) {
					dropTree(full);
				} else {
					walkAndPrune(full, shouldDropFile, shouldDropDir);
					try {
						if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
					} catch { /* ignore */ }
				}
			} else if (entry.isFile() && shouldDropFile(entry.name, full)) {
				dropFile(full);
			}
		}
	};

	// Build-time Next.js file trace manifests (never read at runtime) & source maps
	walkAndPrune(
		path.join(standaloneDir, ".next"),
		(name) => name.endsWith(".nft.json") || name.endsWith(".map"),
	);

	// Compiled-away TypeScript sources under standalone/src (keep .md prompts, .mjs workers, LICENSE)
	walkAndPrune(
		path.join(standaloneDir, "src"),
		(name) => name.endsWith(".ts") || name.endsWith(".mts") || name.endsWith(".tsx") || name.endsWith(".map"),
	);

	// Node_modules build/dev/type/map clutter
	const NON_RUNTIME_DIRS = new Set(["test", "tests", "__tests__", "docs", "doc", "examples", "example"]);
	walkAndPrune(
		path.join(standaloneDir, "node_modules"),
		(name) =>
			name.endsWith(".map") ||
			name.endsWith(".d.ts") ||
			name.endsWith(".d.mts") ||
			name.endsWith(".d.cts") ||
			name.endsWith(".tsbuildinfo"),
		(dirName, fullPath) => {
			if (!NON_RUNTIME_DIRS.has(dirName)) return false;
			// Never prune runtime data dirs or package roots that legitimately use these names
			return !fullPath.includes(`${path.sep}pi-ai${path.sep}`);
		},
	);

	// Unused pdfjs-dist viewer UI, sandbox, and duplicate minified copies
	const pdfLegacy = path.join(standaloneDir, "node_modules", "pdfjs-dist", "legacy");
	dropTree(path.join(pdfLegacy, "web"));
	for (const extra of ["pdf.min.mjs", "pdf.worker.min.mjs", "pdf.sandbox.mjs", "pdf.sandbox.min.mjs"]) {
		dropFile(path.join(pdfLegacy, "build", extra));
	}

	// Build-time-only font metrics table in Next.js (never read by standalone runtime)
	dropFile(path.join(standaloneDir, "node_modules", "next", "dist", "server", "capsize-font-metrics.json"));

	// Shiki grammars/themes under server standalone node_modules:
	// code highlighting runs exclusively in the browser from .next/static/chunks;
	// SSR statically imports @shikijs/engine-oniguruma from shiki/dist/bundle-full.mjs,
	// while langs/ and themes/ are lazy-loaded only on highlight().
	const shikiBase = path.join(standaloneDir, "node_modules", "@streamdown", "code", "node_modules", "@shikijs");
	for (const sub of ["langs", "themes"]) {
		dropTree(path.join(shikiBase, sub));
	}

	if (removedFiles > 0) {
		console.log(`[build-server] pruned ${removedFiles} non-runtime files (-${(savedBytes / 1048576).toFixed(2)} MiB)`);
	}
}
pruneStandalonePayload(STANDALONE);

// 3) Sanity: runtime-read assets must be present, including prompts and
//    PDF.js's WASM image resources, which are loaded on demand.
for (const asset of [
	path.join("scripts", "plugin-loader.cjs"),
	path.join("src", "server", "session-query", "worker.cjs"),
	path.join("src", "server", "session-query", "sqlite.cjs"),
	path.join("src", "server", "session-query", "grep.cjs"),
	path.join("public", "plugin-loader.js"),
	path.join("src", "agent", "system-prompt.md"),
	path.join("src", "agent", "prompts", "teacher", "20-teaching.md"),
	path.join("src", "agent", "prompts", "side-chat", "00-base.md"),
	path.join("src", "agent", "prompts", "side-chat", "90-style.md"),
	...["jbig2.wasm", "openjpeg.wasm", "qcms_bg.wasm"].map((file) => path.join("node_modules", "pdfjs-dist", "wasm", file)),
]) {
	if (!exists(path.join(STANDALONE, asset))) {
		console.error(`[build-server] runtime asset missing from the trace: ${asset}`);
		process.exit(1);
	}
}

console.log("[build-server] server payload ready:", STANDALONE);