import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { PLUGIN_API_VERSION, PLUGIN_ID_PATTERN, parsePluginManifest } from "../core/plugins.ts";
import { Compile } from "typebox/compile";
import { createPluginQuestionParameters, preparePluginQuestionType } from "../core/plugin-questions.ts";
import type { PluginQuestionVariant } from "../core/plugin-questions.ts";
import type { NativePluginQuestionDefinition } from "../agent/plugin-question-tools.ts";
import { preparePluginProblemType, createPluginProblemParameters, type NativePluginProblemDefinition } from "../core/plugin-problems.ts";
import type { NativePluginProblemContribution } from "../agent/plugin-problem-tools.ts";
import type { PluginAgentKind, PluginBackendContext, PluginBackendModule, PluginCleanup, PluginFrontendContext, PluginInfo, PluginInference, PluginInstructions, PluginLearningData, PluginManifest, PluginNotification, PluginToolContext, PluginTools } from "../core/plugins.ts";
import type { PluginAgentService } from "../core/plugin-agents.ts";
import type { PluginWorkerService } from "../core/plugin-workers.ts";
import type { ServerEvent } from "../core/events.ts";
import { safePluginDataDirectory } from "../store/plugin-data-paths.ts";

/** Expected host/transport failure. Exceptions thrown by plugin handlers stay ordinary 500 errors. */
export class PluginHostError extends Error {
	constructor(public readonly status: number, message: string) {
		super(message); this.name = "PluginHostError";
		Object.defineProperty(this, Symbol.for("learnharness.plugin-host-error"), { value: true });
	}
}
/** Works across Next module instances holding the same process-global host. */
export function isPluginHostError(error: unknown): error is { status: number; message: string } {
	if (!error || typeof error !== "object") return false;
	try {
		const value = error as Record<string | symbol, unknown>;
		return value[Symbol.for("learnharness.plugin-host-error")] === true &&
			typeof value.message === "string" && typeof value.status === "number" &&
			[400, 404, 409, 413, 500, 503].includes(value.status);
	} catch { return false; }
}

export interface PluginHostDependencies {
	directory: string;
	/** App-owned flat built packages and a separate writable data root. */
	core?: { directory: string; dataDirectory: string; ids: readonly string[] };
	appVersion: string;
	createServices(info: { manifest: PluginManifest; directory: string; dataDirectory: string; signal: AbortSignal; cleanup: (fn: PluginCleanup) => void }): {
		learning: PluginLearningData; inference: PluginInference; agents: PluginAgentService; workers: PluginWorkerService;
		createBackgroundTool: PluginBackendContext["createBackgroundTool"];
	};
	/** One process-wide pure converter; no backend services are needed for uploads. */
	convertDocument?: (request: Request, signal: AbortSignal) => ReturnType<PluginFrontendContext["documents"]["toMarkdown"]>;
	onChange?: () => void;
	onNotification?: (notification: PluginNotification) => void;
	subscribeEvents?: (listener: (event: ServerEvent) => void) => () => void;
	/** Startup installation/recovery failures, including failures before a package directory exists. */
	installationErrors?: Record<string, string>;
}
interface Instructions { agents: Set<PluginAgentKind>; text: string }
interface Tools { agents: Set<PluginAgentKind>; create: PluginTools["create"] }
type QuestionDefinition = NativePluginQuestionDefinition;
/** Frozen per-turn provenance, admitted atomically with ordinary package contributions. */
export interface PluginQuestionContribution {
	pluginId: string;
	definition: QuestionDefinition;
	variant: PluginQuestionVariant;
	signal: AbortSignal;
	requireActive(): void;
}
export type PluginQuestionResolution =
	| { status: "available"; definition: QuestionDefinition; signal: AbortSignal; requireActive(): void }
	| { status: "incompatible" }
	| { status: "unavailable" };
export type PluginProblemResolution =
	| { status: "available"; definition: NativePluginProblemDefinition; signal: AbortSignal; requireActive(): void }
	| { status: "incompatible" | "unavailable" };
export interface PluginAgentContributions { instructions: string[]; tools: AgentTool<any>[]; questionTypes?: PluginQuestionContribution[]; problemTypes?: NativePluginProblemContribution[] }
interface Activation {
	controller: AbortController;
	cleanups: PluginCleanup[];
	handlers: Map<string, (input: unknown) => unknown | Promise<unknown>>;
	instructions: Set<Instructions>;
	tools: Set<Tools>;
	questions: Map<string, QuestionDefinition>;
	problems: Map<string, NativePluginProblemDefinition>;
	ready: boolean;
}
interface Package {
	info: PluginInfo;
	rootDirectory: string;
	directory: string;
	files: Map<string, Buffer>;
	filePaths: Map<string, string>;
	activation?: Activation;
	backend?: PluginBackendModule;
	blocked?: boolean;
	contributionWarning?: string;
}
interface State { version: 1; enabled: Record<string, boolean> }
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
const exists = (p: string) => { try { fs.lstatSync(p); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; } };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const operationId = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
// Common native provider subset: no punctuation, leading digit, or >64-char names.
const nativeToolName = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const agentKinds: readonly PluginAgentKind[] = ["prober", "teacher", "practice"];
function targets(agents: PluginAgentKind[]): Set<PluginAgentKind> {
	if (!Array.isArray(agents) || !agents.length || !agents.every(agent => agentKinds.includes(agent))) throw new Error("Plugin contributions require explicit nonempty prober/teacher/practice targets");
	return new Set(agents);
}
const safeSegment = (p: string) => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(p);

function readState(filename: string): State {
	if (!exists(filename)) return { version: 1, enabled: Object.create(null) };
	if (!fs.lstatSync(filename).isFile() || fs.lstatSync(filename).isSymbolicLink()) throw new Error("Unsafe plugins-state.json");
	const value: unknown = JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ filename, "utf8"));
	if (!object(value) || value.version !== 1 || !object(value.enabled)) throw new Error("Invalid or unsupported plugins-state.json");
	const enabled: Record<string, boolean> = Object.create(null);
	for (const [id, flag] of Object.entries(value.enabled)) {
		if (!PLUGIN_ID_PATTERN.test(id) || typeof flag !== "boolean") throw new Error("Invalid plugins-state.json enabled entry");
		enabled[id] = flag;
	}
	return { version: 1, enabled };
}
function writeState(filename: string, state: State): void {
	const temp = `${filename}.${randomUUID()}.tmp`;
	try {
		const fd = fs.openSync(temp, "wx", 0o600);
		try { fs.writeFileSync(fd, JSON.stringify(state)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
		fs.renameSync(temp, filename);
	} finally { if (exists(temp)) fs.unlinkSync(temp); }
}
function pluginRoot(directory: string): void {
	if (!fs.statSync(directory).isDirectory()) throw new Error("Unsafe plugin directory");
}
function manifestWarning(manifest: PluginManifest, declaredApiVersion: number, folder: string, appVersion: string): string | undefined {
	const warnings: string[] = [];
	if (manifest.id !== folder) warnings.push(`插件目录 ${folder} 与清单 ID 不同，按 ${manifest.id} 加载`);
	if (declaredApiVersion !== PLUGIN_API_VERSION) warnings.push(`插件声明接口版本 ${declaredApiVersion}，当前接口版本 ${PLUGIN_API_VERSION}`);
	const numbers = (version: string) => version.match(/^\d+(?:\.\d+)*/)?.[0].split(".").map(Number) ?? [];
	const minimum = numbers(manifest.minAppVersion), current = numbers(appVersion);
	if (minimum.length && current.length) {
		for (let index = 0; index < Math.max(minimum.length, current.length); index++) {
			const difference = (current[index] ?? 0) - (minimum[index] ?? 0);
			if (difference < 0) warnings.push(`插件要求 App ≥ ${manifest.minAppVersion}，当前 ${appVersion}`);
			if (difference !== 0) break;
		}
	}
	return warnings.length ? warnings.join("。") : undefined;
}
function snapshot(rootDirectory: string, id: string, appVersion: string, origin: "core" | "community"): Package {
	pluginRoot(rootDirectory);
	const directory = origin === "core" ? rootDirectory : path.join(/* turbopackIgnore: true */ rootDirectory, "dist");
	if (!exists(directory)) throw new Error("Missing plugin build: expected dist/manifest.json. Build the plugin into dist/ or install a built package there.");
	pluginRoot(directory);
	const files = new Map<string, Buffer>();
	const filePaths = new Map<string, string>();
	const tree = new Set<string>();
	function collect(relative: string): void {
		const folder = fs.realpathSync(/* turbopackIgnore: true */ path.join(/* turbopackIgnore: true */ directory, relative));
		if (tree.has(folder)) return;
		tree.add(folder);
		for (const name of fs.readdirSync(/* turbopackIgnore: true */ folder).sort()) {
			if (!safeSegment(name) || name === "data") continue;
			const file = relative ? `${relative}/${name}` : name;
			const absolute = path.join(/* turbopackIgnore: true */ folder, name);
			const stat = fs.statSync(absolute);
			if (stat.isDirectory()) collect(file);
			else if (stat.isFile()) {
				const target = fs.realpathSync(/* turbopackIgnore: true */ absolute);
				filePaths.set(file, target);
				files.set(file, fs.readFileSync(/* turbopackIgnore: true */ target));
			}
		}
		tree.delete(folder);
	}
	collect("");
	const manifestBytes = files.get("manifest.json");
	if (!manifestBytes) throw new Error("Missing manifest.json");
	const raw = JSON.parse(manifestBytes.toString("utf8"));
	const manifest = Object.freeze(parsePluginManifest(raw, id, appVersion));
	for (const entry of [manifest.main, manifest.backend, manifest.styles]) if (entry && !files.has(entry)) throw new Error(`Missing plugin entry: ${entry}`);
	const hash = createHash("sha256");
	for (const [file, bytes] of files) { hash.update(`${file.length}:${file}:${bytes.length}:`); hash.update(bytes); }
	const warning = manifestWarning(manifest, raw.apiVersion, id, appVersion);
	return { rootDirectory, directory, files, filePaths, info: { id: manifest.id, origin, manifest, enabled: false, status: "disabled", revision: hash.digest("hex"), ...(warning ? { warning } : {}) } };
}
const mimeTypes: Record<string, string> = {
	".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
	".woff": "font/woff", ".woff2": "font/woff2", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8",
};

/** Injectable, trusted-local-code host. Importing this module does no IO. */
export function createPluginHost(deps: PluginHostDependencies) {
	// Installed packages/state are runtime inputs, not build-time dependencies.
	const directory = path.resolve(/* turbopackIgnore: true */ deps.directory);
	const stateFile = path.resolve(/* turbopackIgnore: true */ directory, "..", "plugins-state.json");
	const core = deps.core ? { ...deps.core, ids: Object.freeze([...deps.core.ids]) } : undefined;
	const sidecar = path.join(process.cwd(), "scripts", "plugin-loader.cjs");
	const nativeRequire = createRequire(sidecar);
	const coreIds = new Set(core?.ids ?? []);
	if (core && (coreIds.size !== core.ids.length || core.ids.some(id => typeof id !== "string" || !PLUGIN_ID_PATTERN.test(id)))) throw new Error("Invalid core plugin catalog");
	if (core) {
		const code = path.resolve(/* turbopackIgnore: true */ core.directory);
		const data = path.resolve(/* turbopackIgnore: true */ core.dataDirectory);
		const relative = path.relative(code, data);
		if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) throw new Error("Core plugin data must be outside app-owned code");
	}
	const coreData = core ? { directory: core.dataDirectory, ids: core.ids } : undefined;
	let conflicts: { id: string; error: string }[] = [];
	const packages = new Map<string, Package>();
	const questionControllers = new WeakMap<QuestionDefinition, AbortController>();
	const problemControllers = new WeakMap<NativePluginProblemDefinition, AbortController>();
	let initialized = false, disposed = false;
	let serial: Promise<unknown> = Promise.resolve();
	let disposing: Promise<void> | undefined;
	const assertOpen = () => { if (disposed) throw new PluginHostError(503, "Plugin host is disposed"); };
	const change = () => { if (disposed) return; try { deps.onChange?.(); } catch { /* Observers do not own host lifecycle. */ } };
	const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
		const result = serial.then(fn); serial = result.catch(() => {}); return result;
	};
	const get = (id: string) => { const pkg = packages.get(id); if (!pkg) throw new PluginHostError(404, `Unknown plugin: ${id}`); return pkg; };
	const live = (pkg: Package, activation: Activation) => !disposed && pkg.activation === activation && !activation.controller.signal.aborted;

	async function deactivate(pkg: Package): Promise<string[]> {
		const activation = pkg.activation;
		if (!activation) return [];
		pkg.activation = undefined; // Invalidate callbacks BEFORE abort listeners and cleanup run.
		activation.ready = false;
		activation.handlers.clear();
		activation.instructions.clear();
		activation.tools.clear();
		activation.questions.clear();
		activation.problems.clear();
		activation.controller.abort();
		const failures: string[] = [];
		for (const cleanup of activation.cleanups.splice(0).reverse()) {
			try { await cleanup(); } catch (e) { failures.push(errorText(e)); }
		}
		return failures;
	}
	async function activate(pkg: Package): Promise<void> {
		assertOpen();
		if (!pkg.info.manifest || pkg.blocked) {
			pkg.info.status = "error";
			return;
		}
		const manifest = pkg.info.manifest;
		const activation: Activation = { controller: new AbortController(), cleanups: [], handlers: new Map(), instructions: new Set(), tools: new Set(), questions: new Map(), problems: new Map(), ready: false };
		pkg.activation = activation;
		const requireLive = () => { if (!live(pkg, activation)) throw new Error("Plugin activation is no longer active"); };
		const cleanup = (fn: PluginCleanup) => {
			if (typeof fn !== "function") throw new Error("Plugin cleanup must be a function");
			if (live(pkg, activation)) activation.cleanups.push(fn);
			else { try { Promise.resolve(fn()).catch(() => {}); } catch { /* Late cleanup still gets a chance to release resources. */ } }
		};
		try {
			if (manifest.backend) {
				pluginRoot(pkg.rootDirectory);
				const dataDirectory = safePluginDataDirectory(directory, manifest.id, coreData, true)!;
				const services = deps.createServices({ manifest, directory: pkg.directory, dataDirectory, signal: activation.controller.signal, cleanup });
				cleanup(() => services.agents.dispose());
				cleanup(() => services.workers.dispose());
				const ctx: PluginBackendContext = {
					manifest, directory: pkg.directory, dataDirectory, signal: activation.controller.signal, cleanup, ...services,
					createBackgroundTool(context, definition) { requireLive(); return services.createBackgroundTool(context, definition); },
					registerInstructions(contribution: PluginInstructions) {
						requireLive();
						const agents = targets(contribution?.agents);
						if (typeof contribution.text !== "string" || !contribution.text.trim()) throw new Error("Plugin instructions must contain nonempty text");
						const registered = { agents, text: contribution.text };
						activation.instructions.add(registered);
						return () => { activation.instructions.delete(registered); };
					},
					registerTools(contribution: PluginTools) {
						requireLive();
						const agents = targets(contribution?.agents);
						if (typeof contribution.create !== "function") throw new Error("Plugin tools require a native tool factory");
						const registered = { agents, create: contribution.create.bind(contribution) };
						activation.tools.add(registered);
						return () => { activation.tools.delete(registered); };
					},
					registerQuestionType(definition) {
						requireLive();
						const registered = preparePluginQuestionType(definition);
						if (activation.questions.has(registered.id)) throw new Error(`Duplicate plugin question type: ${registered.id}`);
						const controller = new AbortController();
						questionControllers.set(registered, controller);
						activation.questions.set(registered.id, registered);
						if (activation.ready) change();
						return () => {
							if (activation.questions.get(registered.id) !== registered) return;
							activation.questions.delete(registered.id);
							controller.abort();
							if (activation.ready && live(pkg, activation)) change();
						};
					},
					registerProblemType(definition) {
						requireLive();
						const registered = preparePluginProblemType(definition);
						if (activation.problems.has(registered.id)) throw new Error(`Duplicate plugin problem type: ${registered.id}`);
						const controller = new AbortController();
						problemControllers.set(registered, controller);
						activation.problems.set(registered.id, registered);
						if (activation.ready) change();
						return () => {
							if (activation.problems.get(registered.id) !== registered) return;
							activation.problems.delete(registered.id);
							controller.abort();
							if (activation.ready && live(pkg, activation)) change();
						};
					},
					handle(name, handler) {
						requireLive();
						if (!operationId.test(name) || typeof handler !== "function") throw new Error("Invalid plugin operation id or handler");
						if (activation.handlers.has(name)) throw new Error(`Duplicate plugin operation: ${name}`);
						// Unique token prevents a stale unregister from deleting a replacement.
						const registered = (input: unknown) => handler(input);
						activation.handlers.set(name, registered);
						return () => { if (activation.handlers.get(name) === registered) activation.handlers.delete(name); };
					},
					events: {
						on(listener) {
							requireLive();
							if (typeof listener !== "function") throw new Error("Invalid plugin event listener");
							let subscribed = true;
							const unsubscribe = deps.subscribeEvents?.(event => {
								if (!subscribed || !live(pkg, activation)) return;
								try { Promise.resolve(listener(event)).catch(() => {}); } catch { /* Isolate plugin listeners. */ }
							});
							const off = () => { if (subscribed) { subscribed = false; unsubscribe?.(); } };
							cleanup(off); return off;
						},
						emit(topic, data) {
							if (!live(pkg, activation)) return;
							if (!operationId.test(topic)) throw new Error("Invalid plugin notification topic");
							try { deps.onNotification?.({ pluginId: manifest.id, topic, data }); } catch { /* Isolate observers. */ }
						},
					},
				};
				if (!pkg.backend) {
					// Keep the runtime entry outside Next's traced module graph.
					const loader = nativeRequire(sidecar) as { load(filename: string): PluginBackendModule };
					pkg.backend = loader.load(pkg.filePaths.get(manifest.backend)!);
					if (!pkg.backend || typeof pkg.backend.activate !== "function") throw new Error("Plugin backend must export activate(context)");
				}
				const returned = await pkg.backend.activate(ctx);
				if (returned !== undefined) cleanup(returned);
			}
			if (!live(pkg, activation)) { await deactivate(pkg); pkg.info.status = "disabled"; return; }
			activation.ready = true;
			pkg.info.status = "active";
			delete pkg.contributionWarning;
			delete pkg.info.error;
		} catch (e) {
			const failures = await deactivate(pkg);
			pkg.info.status = "error";
			pkg.info.error = [errorText(e), ...failures.map(f => `Cleanup: ${f}`)].join("; ");
		}
	}

	async function discover(state: State): Promise<void> {
		const installationErrors = deps.installationErrors ?? {};
		const candidates = new Map<string, Package>();
		const previousIds = new Map([...packages.values()].map(pkg => [pkg.rootDirectory, pkg.info.id]));
		const startupError = (id: string) => Object.hasOwn(installationErrors, id) ? installationErrors[id] : undefined;
		const communityFolders = fs.readdirSync(/* turbopackIgnore: true */ directory).filter(folder => {
			const stat = fs.lstatSync(path.join(/* turbopackIgnore: true */ directory, folder));
			return stat.isDirectory() || stat.isSymbolicLink();
		});
		conflicts = [];
		const sources = [
			...[...coreIds].sort().map(folder => ({ folder, origin: "core" as const })),
			...[...new Set([...communityFolders, ...Object.keys(installationErrors).filter(id => !coreIds.has(id))])].sort().map(folder => ({ folder, origin: "community" as const })),
		];
		for (const { folder, origin } of sources) {
			const root = path.join(/* turbopackIgnore: true */ origin === "core" ? core!.directory : directory, folder);
			let candidate: Package;
			try {
				const folderError = startupError(folder);
				if (folderError) throw new Error(`Plugin startup failed: ${folderError}`);
				candidate = snapshot(root, folder, deps.appVersion, origin);
				const error = startupError(candidate.info.id);
				if (error) throw new Error(`Plugin startup failed: ${error}`);
				if (origin === "core" && !coreIds.has(candidate.info.id)) throw new Error(`Unknown Core plugin ID: ${candidate.info.id}`);
			} catch (error) {
				if (origin === "community" && coreIds.has(folder)) {
					conflicts.push({ id: folder, error: `Community package ${folder} was skipped: this ID is reserved for a Core plugin. Its files were not changed.` });
					continue;
				}
				const id = previousIds.get(root) ?? folder;
				candidate = { rootDirectory: root, directory: root, files: new Map(), filePaths: new Map(), info: { id, origin, enabled: false, status: "error", error: errorText(error), revision: "" }, blocked: true };
			}
			const { id } = candidate.info;
			if (origin === "community" && coreIds.has(id)) {
				conflicts.push({ id, error: `Community package ${folder} was skipped: this ID is reserved for a Core plugin. Its files were not changed.` });
				continue;
			}
			const prior = candidates.get(id);
			if (prior && !prior.blocked) {
				if (!candidate.blocked) conflicts.push({ id, error: `Plugin directory ${folder} was skipped because plugin ID ${id} is already installed` });
				continue;
			}
			candidates.set(id, candidate);
		}
		for (const [id, current] of packages) {
			const candidate = candidates.get(id);
			if (candidate && !candidate.blocked && !current.blocked && candidate.info.revision === current.info.revision && candidate.directory === current.directory &&
				[...candidate.filePaths].every(([file, target]) => current.filePaths.get(file) === target)) {
				candidates.set(id, current);
				continue;
			}
			const failures = await deactivate(current);
			for (const file of current.filePaths.values()) delete nativeRequire.cache[file];
			if (candidate && failures.length) candidate.info.error = [candidate.info.error, `Cleanup: ${failures.join("; ")}`].filter(Boolean).join("; ");
		}
		packages.clear();
		for (const [id, candidate] of candidates) packages.set(id, candidate);
		for (const [id, pkg] of packages) {
			pkg.info.enabled = state.enabled[id] === true;
			if (pkg.blocked) continue;
			if (pkg.info.enabled) {
				if (!pkg.activation?.ready) {
					const cleanupError = pkg.info.error?.startsWith("Cleanup: ") ? pkg.info.error : undefined;
					await activate(pkg);
					if (cleanupError) pkg.info.error = [pkg.info.error, cleanupError].filter(Boolean).join("; ");
				}
			} else if (pkg.activation || pkg.info.status !== "disabled") {
				delete pkg.contributionWarning;
				const failures = await deactivate(pkg);
				pkg.info.status = failures.length ? "error" : "disabled";
				pkg.info.error = failures.length ? `Cleanup: ${failures.join("; ")}` : undefined;
			}
		}
	}
	async function initializeInternal(): Promise<void> {
		assertOpen();
		if (initialized) return;
		const state = readState(stateFile); // Never hide corrupt/future state or execute code first.
		fs.mkdirSync(directory, { recursive: true });
		pluginRoot(directory);
		await discover(state);
		initialized = true; change();
	}

	/** One synchronous per-turn snapshot. Failed packages contribute nothing, not even instructions. */
	function agentContributions(context: PluginToolContext, reservedToolNames: readonly string[]): PluginAgentContributions {
		assertOpen();
		if (!initialized) throw new PluginHostError(503, "Plugin host is not initialized");
		if (!context || typeof context.chatId !== "string" || !context.chatId.trim() || !agentKinds.includes(context.agent)) throw new PluginHostError(400, "Invalid plugin tool context");
		const turn = Object.freeze({ chatId: context.chatId, agent: context.agent });
		const names = new Set(reservedToolNames);
		const result: PluginAgentContributions = { instructions: [], tools: [] };
		// Capture ALL registration lists before any factory can change registrations.
		const contributions = [...packages.keys()].sort().flatMap(id => {
			const pkg = packages.get(id)!, activation = pkg.activation;
			return pkg.info.enabled && activation?.ready && live(pkg, activation)
				? [{ pkg, activation, instructions: [...activation.instructions], factories: [...activation.tools], questions: [...activation.questions.values()], problems: [...activation.problems.values()] }]
				: [];
		});
		for (const { pkg, activation, instructions, factories, questions, problems } of contributions) {
			try {
				const texts = instructions.filter(item => item.agents.has(turn.agent)).map(item => item.text);
				const tools: AgentTool<any>[] = [];
				const packageNames = new Set<string>();
				for (const factory of factories.filter(item => item.agents.has(turn.agent))) {
					if (!live(pkg, activation)) break;
					const created: unknown = factory.create(turn);
					if (!Array.isArray(created)) {
						// A contract-violating async factory must not leak an unhandled rejection.
						if (created && typeof (created as { then?: unknown }).then === "function") void Promise.resolve(created).catch(() => {});
						throw new Error("Plugin tool factory must synchronously return a native tool array");
					}
					for (const tool of created as AgentTool<any>[]) {
						if (!tool || typeof tool.name !== "string" || !nativeToolName.test(tool.name)) throw new Error("Invalid native plugin tool name (letter/underscore first, letters/digits/_/-, max 64 characters)");
						if (names.has(tool.name) || packageNames.has(tool.name)) throw new Error(`Plugin tool name collision: ${tool.name}`);
						if (typeof tool.execute !== "function" || typeof tool.label !== "string" || typeof tool.description !== "string" ||
							(tool.prepareArguments !== undefined && typeof tool.prepareArguments !== "function") ||
							(tool.executionMode !== undefined && tool.executionMode !== "parallel" && tool.executionMode !== "sequential") ||
							(tool.replay !== undefined && tool.replay !== "safe" && tool.replay !== "never")) throw new Error(`Invalid native plugin tool definition: ${tool.name}`);
						try {
							Compile(tool.parameters);
							if (tool.outputSchema !== undefined) Compile(tool.outputSchema);
						} catch (error) { throw new Error(`Invalid native plugin tool schema (${tool.name}): ${errorText(error)}`); }
						packageNames.add(tool.name);
						const execute = tool.execute, prepare = tool.prepareArguments;
						const requireActive = () => { if (!live(pkg, activation)) throw new PluginHostError(409, `Plugin ${pkg.info.id} is disabled or unavailable`); };
						tools.push({
							...tool,
							...(prepare ? { prepareArguments: args => { requireActive(); return prepare.call(tool, args); } } : {}),
							async execute(toolCallId, input, signal, onUpdate) {
								requireActive();
								const combined = signal ? AbortSignal.any([signal, activation.controller.signal]) : activation.controller.signal;
								combined.throwIfAborted();
								const output = await execute.call(tool, toolCallId, input, combined, onUpdate ? update => {
									if (live(pkg, activation) && !combined.aborted) onUpdate(update);
								} : undefined);
								combined.throwIfAborted();
								return output;
							},
						});
					}
				}
				const questionTypes: PluginQuestionContribution[] = [];
				const variant = turn.agent === "prober" ? "probe" : turn.agent === "teacher" ? "teach" : undefined;
				if (variant) for (const definition of questions) {
					const tool = definition[variant];
					if (!tool) continue;
					if (names.has(tool.toolName) || packageNames.has(tool.toolName)) throw new Error(`Plugin tool name collision: ${tool.toolName}`);
					createPluginQuestionParameters(definition, variant);
					packageNames.add(tool.toolName);
					questionTypes.push(Object.freeze({
						pluginId: pkg.info.id, definition, variant, signal: activation.controller.signal,
						requireActive() { if (!live(pkg, activation)) throw new PluginHostError(409, `Plugin ${pkg.info.id} is disabled or unavailable`); },
					}));
				}
				const problemTypes: NativePluginProblemContribution[] = [];
				if (turn.agent === "practice") for (const definition of problems) {
					const tool = definition.tool;
					if (names.has(tool.toolName) || packageNames.has(tool.toolName)) throw new Error(`Plugin tool name collision: ${tool.toolName}`);
					createPluginProblemParameters(definition);
					packageNames.add(tool.toolName);
					problemTypes.push(Object.freeze({ pluginId: pkg.info.id, definition,
						signal: AbortSignal.any([activation.controller.signal, problemControllers.get(definition)!.signal]),
						requireActive() {
							if (!live(pkg, activation) || activation.problems.get(definition.id) !== definition) throw new PluginHostError(409, `Plugin ${pkg.info.id} is disabled or unavailable`);
						} }));
				}
				if (!live(pkg, activation)) continue;
				for (const name of packageNames) names.add(name);
				result.instructions.push(...texts);
				result.tools.push(...tools);
				if (questionTypes.length) (result.questionTypes ??= []).push(...questionTypes);
				if (problemTypes.length) (result.problemTypes ??= []).push(...problemTypes);
				if (pkg.contributionWarning !== undefined) {
					delete pkg.contributionWarning;
					delete pkg.info.error;
					change(); // The current loadout recovered; independent package diagnostics remain.
				}
			} catch (e) {
				if (!live(pkg, activation)) continue;
				const warning = `Agent contributions (${turn.agent}): ${errorText(e)}`;
				if (pkg.contributionWarning !== warning) {
					pkg.contributionWarning = warning;
					pkg.info.error = warning;
					change(); // Activation stays active: views, assets and operations remain usable.
				}
			}
		}
		return result;
	}

	return {
		initialize: () => enqueue(initializeInternal),
		agentContributions,
		resolveQuestionType(pluginId: string, typeId: string, contractVersion: number): PluginQuestionResolution {
			assertOpen();
			if (!initialized) throw new PluginHostError(503, "Plugin host is not initialized");
			const pkg = packages.get(pluginId), activation = pkg?.activation;
			if (!pkg || !pkg.info.enabled || !activation?.ready || !live(pkg, activation)) return { status: "unavailable" };
			const definition = activation.questions.get(typeId);
			if (!definition) return { status: "unavailable" };
			if (definition.incompatibleContractVersions?.includes(contractVersion)) return { status: "incompatible" };
			if (definition.contractVersion !== contractVersion) return { status: "unavailable" };
			return { status: "available", definition, signal: AbortSignal.any([activation.controller.signal, questionControllers.get(definition)!.signal]),
				requireActive() {
					if (!live(pkg, activation) || activation.questions.get(typeId) !== definition) throw new PluginHostError(409, `Plugin ${pkg.info.id} is disabled or unavailable`);
				} };
		},
		resolveProblemType(pluginId: string, typeId: string, contractVersion: number): PluginProblemResolution {
			assertOpen();
			if (!initialized) throw new PluginHostError(503, "Plugin host is not initialized");
			const pkg = packages.get(pluginId), activation = pkg?.activation;
			if (!pkg || !pkg.info.enabled || !activation?.ready || !live(pkg, activation)) return { status: "unavailable" };
			const definition = activation.problems.get(typeId);
			if (!definition) return { status: "unavailable" };
			if (definition.incompatibleContractVersions?.includes(contractVersion)) return { status: "incompatible" };
			if (definition.contractVersion !== contractVersion) return { status: "unavailable" };
			return { status: "available", definition, signal: AbortSignal.any([activation.controller.signal, problemControllers.get(definition)!.signal]),
				requireActive() {
					if (!live(pkg, activation) || activation.problems.get(typeId) !== definition) throw new PluginHostError(409, `Plugin ${pkg.info.id} is disabled or unavailable`);
				} };
		},
		conflicts(): { id: string; error: string }[] { assertOpen(); return conflicts.map(value => ({ ...value })); },
		list(): PluginInfo[] {
			assertOpen();
			return [...packages.values()].map(({ info }) => ({ ...info, ...(info.manifest ? { manifest: { ...info.manifest } } : {}) })).sort((a, b) => a.id.localeCompare(b.id));
		},
		setEnabled(id: string, enabled: boolean): Promise<void> {
			// Let a cooperative in-flight activation finish so queued teardown cannot deadlock.
			if (!enabled) {
				const activation = packages.get(id)?.activation;
				if (activation && !activation.ready) activation.controller.abort();
			}
			return enqueue(async () => {
				assertOpen(); await initializeInternal();
				if (!PLUGIN_ID_PATTERN.test(id) || typeof enabled !== "boolean") throw new PluginHostError(400, "Invalid plugin enable request");
				const pkg = get(id);
				const state = readState(stateFile); // Recheck before overwriting externally changed state.
				state.enabled[id] = enabled; writeState(stateFile, state);
				if (enabled) await discover(state);
				else {
					pkg.info.enabled = false;
					delete pkg.contributionWarning;
					const failures = await deactivate(pkg);
					pkg.info.status = failures.length || pkg.blocked ? "error" : "disabled";
					pkg.info.error = failures.length ? `Cleanup: ${failures.join("; ")}` : pkg.blocked ? pkg.info.error : undefined;
				}
				change();
			});
		},
		refresh: () => enqueue(async () => { assertOpen(); await initializeInternal(); await discover(readState(stateFile)); change(); }),
		async call(id: string, operation: string, input?: unknown): Promise<unknown> {
			assertOpen();
			const pkg = get(id), activation = pkg.activation;
			if (!pkg.info.enabled || !activation?.ready || !live(pkg, activation)) throw new PluginHostError(409, "Plugin is disabled or unavailable");
			if (!operationId.test(operation)) throw new PluginHostError(400, "Invalid plugin operation id");
			const handler = activation.handlers.get(operation);
			if (!handler) throw new PluginHostError(404, `Unknown plugin operation: ${operation}`);
			return handler(input);
		},
		async convertDocument(id: string, request: Request): ReturnType<PluginFrontendContext["documents"]["toMarkdown"]> {
			assertOpen();
			const pkg = get(id), activation = pkg.activation;
			if (!pkg.info.enabled || !activation?.ready || !live(pkg, activation)) throw new PluginHostError(409, "Plugin is disabled or unavailable");
			const requireCurrent = () => {
				assertOpen();
				if (!pkg.info.enabled || !activation.ready || !live(pkg, activation)) throw new PluginHostError(409, "Plugin is disabled or unavailable");
				if (request.signal.aborted) throw new PluginHostError(409, "Document conversion was cancelled");
			};
			requireCurrent();
			if (!deps.convertDocument) throw new PluginHostError(503, "Document conversion is unavailable");
			const signal = AbortSignal.any([activation.controller.signal, request.signal]);
			try {
				const result = await deps.convertDocument(request, signal);
				requireCurrent();
				return result;
			} catch (error) { requireCurrent(); throw error; }
		},
		asset(id: string, segments: string[]): { bytes: Uint8Array; contentType: string } {
			assertOpen();
			const pkg = get(id), manifest = pkg.info.manifest;
			if (!pkg.info.enabled || pkg.info.status !== "active" || !manifest || pkg.blocked) throw new PluginHostError(409, "Plugin assets are disabled or unavailable");
			if (!segments.length || !segments.every(safeSegment)) throw new PluginHostError(400, "Invalid plugin asset path");
			const file = segments.join("/");
			if (file !== manifest.main && file !== manifest.styles && !(segments.length > 1 && segments[0] === "assets")) throw new PluginHostError(404, "Plugin asset is not allowlisted");
			if (segments.some(s => s === "data") || file === manifest.backend) throw new PluginHostError(404, "Private plugin file");
			const bytes = pkg.files.get(file);
			if (!bytes) throw new PluginHostError(404, "Unknown plugin asset");
			return { bytes: Uint8Array.from(bytes), contentType: mimeTypes[path.extname(file).toLowerCase()] ?? "application/octet-stream" };
		},
		dispose(): Promise<void> {
			if (disposing) return disposing;
			disposed = true; // Immediately fence callers, including queued work.
			for (const pkg of packages.values()) pkg.activation?.controller.abort();
			disposing = enqueue(async () => {
				for (const pkg of packages.values()) { await deactivate(pkg); pkg.info.status = "disabled"; }
			});
			return disposing;
		},
	};
}
