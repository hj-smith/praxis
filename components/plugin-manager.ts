import type {
	PluginAction, PluginCleanup, PluginFrontendContext, PluginFrontendModule, PluginInfo,
	PluginNotification, PluginView, ServerEvent, PluginCodeBlockRenderer, PluginToolRenderer,
	PluginActionContext, PluginActionPlacement, PluginSettingsRegistration, PluginPageActionContext, PluginActionShortcut,
} from "@/src/core";

import { preparePluginShortcut, copyPluginSubmissionTarget, preparePluginSubmissionInterceptor, type PluginSubmissionInterceptor, type PluginSubmissionTarget } from "../src/core/index.ts";
import { orderSubmissionInterceptors, type SubmissionInterceptorRegistration } from "./plugin-submission-runner.ts";

export type PluginMount = (container: HTMLElement, signal: AbortSignal) => ReturnType<PluginView["mount"]>;
export interface PluginRendererRegistration<T> {
	readonly pluginId: string;
	readonly renderer: T;
}
export type CodeBlockRegistration = PluginRendererRegistration<PluginCodeBlockRenderer>;
export type ToolRendererRegistration = PluginRendererRegistration<PluginToolRenderer>;
export type QuestionRendererRegistration = PluginRendererRegistration<import("@/src/core").PluginQuestionRenderer>;
export type ProblemRendererRegistration = PluginRendererRegistration<import("@/src/core").PluginProblemRenderer>;
export interface FrontendPlugin {
	info: PluginInfo;
	phase: "disabled" | "loading" | "active" | "error";
	error?: string;
	views: PluginView[];
	actions: PluginAction[];
	shortcuts?: readonly { actionId: string; shortcut: PluginActionShortcut }[];
	placements: PluginActionPlacement[];
	actionBusy: string[];
	settings?: PluginSettingsRegistration;
	busy: boolean;
}
export interface PluginSnapshot {
	plugins: FrontendPlugin[];
	readonly codeBlocks: readonly CodeBlockRegistration[];
	readonly toolRenderers: readonly ToolRendererRegistration[];
	readonly questionRenderers?: readonly QuestionRendererRegistration[];
	readonly problemRenderers?: readonly ProblemRendererRegistration[];
	directory: string;
	conflicts: readonly { id: string; error: string }[];
	loading: boolean;
	refreshing: boolean;
	error?: string;
}
interface Lifecycle {
	id: string;
	revision: string;
	controller: AbortController;
	cleanups: Set<PluginCleanup>;
	/** Activation and every cooperative mount/cleanup must settle before reuse. */
	activation: Promise<void>;
	tasks: Set<Promise<void>>;
	teardown?: Promise<void>;
	views: Map<string, PluginView>;
	actions: Map<string, PluginAction>;
	shortcuts: Map<string, PluginActionShortcut>;
	placements: Map<string, PluginActionPlacement>;
	actionBusy: Set<PluginAction>;
	codeBlocks: Map<string, CodeBlockRegistration>;
	toolRenderers: Map<string, ToolRendererRegistration>;
	questionRenderers: Map<string, QuestionRendererRegistration>;
	problemRenderers: Map<string, ProblemRendererRegistration>;
	submissionInterceptors: Map<string, SubmissionInterceptorRegistration>;
	settings?: PluginSettingsRegistration;
	notifications: Set<(event: PluginNotification) => void>;
	events: Set<(event: ServerEvent) => void>;
	resyncs: Set<() => void>;
	phase: "loading" | "active" | "error";
	error?: string;
}
export interface PluginHost {
	/** Exclusive claims supplied by the actual host UI, not backend tool lists. */
	reservedCodeBlockLanguages?: readonly string[];
	reservedToolNames?: readonly string[];
	fetch: typeof fetch;
	importModule(url: string): Promise<PluginFrontendModule>;
	pathname(): string;
	navigate(path: string): void;
	openSettings?(pluginId: string): void;
	createUi?(options: { signal: AbortSignal; pluginId?: string; onError: (error: unknown) => void }): import("@/src/core/plugin-ui").PluginUi;
	style?(url: string, onError: () => void): PluginCleanup;
}

export function pluginViewPath(pluginId: string, viewId: string): string {
	return `/plugins/${encodeURIComponent(pluginId)}/${encodeURIComponent(viewId)}`;
}
export function pluginAssetUrl(info: PluginInfo, path: string): string {
	return `/api/plugins/${encodeURIComponent(info.id)}/assets/${path.split("/").map(encodeURIComponent).join("/")}?revision=${encodeURIComponent(info.revision)}`;
}
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Pure per-window lifecycle owner. No React, polling, or additional SSE source.
 * A lifecycle object IS its activation generation: every async continuation must
 * still own that exact object before registering or publishing anything. */
export class PluginFrontendManager {
	private infos: PluginInfo[] = [];
	private lives = new Map<string, Lifecycle>();
	private teardowns = new Map<string, Promise<void>>();
	private listeners = new Set<() => void>();
	private pending = new Set<string>();
	private cleanupErrors = new Map<string, string>();
	private rendererMounts = new WeakMap<object, Set<() => void>>();
	private submissionPredicateErrors = new WeakMap<object, string>();
	private requestGeneration = 0;
	private mutations = 0;
	private disposed = false;
	private started = false;
	private shortcutPages = new Map<string, { read: () => PluginPageActionContext | undefined }>();
	private snapshot: PluginSnapshot = { plugins: [], codeBlocks: [], toolRenderers: [], directory: "", conflicts: [], loading: true, refreshing: false };
	constructor(private host: PluginHost) {}
	getSnapshot = () => this.snapshot;
	subscribe = (listener: () => void) => {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	};
	private publish(patch: Partial<PluginSnapshot> = {}) {
		if (this.disposed) return;
		this.snapshot = { ...this.snapshot, ...patch,
			codeBlocks: Object.freeze([...this.lives.values()].flatMap(life => [...life.codeBlocks.values()])),
			toolRenderers: Object.freeze([...this.lives.values()].flatMap(life => [...life.toolRenderers.values()])),
			questionRenderers: Object.freeze([...this.lives.values()].flatMap(life => [...life.questionRenderers.values()])),
			problemRenderers: Object.freeze([...this.lives.values()].flatMap(life => [...life.problemRenderers.values()])),
			plugins: this.infos.map(info => {
			const life = this.lives.get(info.id);
			return {
				info, phase: life?.phase ?? (info.enabled ? (info.status === "error" ? "error" : "active") : "disabled"),
				error: life?.error ?? this.cleanupErrors.get(info.id) ?? info.error, views: [...(life?.views.values() ?? [])],
				actions: [...(life?.actions.values() ?? [])], shortcuts: [...(life?.shortcuts ?? [])].map(([actionId, shortcut]) => ({ actionId, shortcut })), placements: [...(life?.placements.values() ?? [])],
				actionBusy: [...(life?.actionBusy ?? [])].filter(action => life?.actions.get(action.id) === action).map(action => action.id), settings: life?.settings, busy: this.pending.has(info.id),
			};
		}) };
		for (const listener of [...this.listeners]) listener();
	}
	start() {
		if (this.started || this.disposed) return;
		this.started = true;
		void this.reload();
	}
	private current(life: Lifecycle): boolean {
		return !this.disposed && !life.controller.signal.aborted && this.lives.get(life.id) === life;
	}
	private report(life: Lifecycle, error: unknown) {
		if (!this.current(life)) return;
		life.error = message(error);
		this.publish();
	}
	private disposeCallback(life: Lifecycle, cleanup: PluginCleanup) {
		const failed = (error: unknown) => {
			// Teardown errors remain visible while a replacement is waiting,
			// but an old orphan must not overwrite a newer active generation.
			const current = this.lives.get(life.id);
			if (this.disposed || (current && current !== life && current.phase !== "loading")) return;
			this.cleanupErrors.set(life.id, message(error)); this.publish();
		};
		try { this.track(life, Promise.resolve(cleanup()).catch(failed)); }
		catch (error) { failed(error); }
	}
	private track(life: Lifecycle, task: Promise<void>) {
		const settled = task.catch(error => this.report(life, error));
		life.tasks.add(settled);
		void settled.then(() => { life.tasks.delete(settled); });
	}
	private addCleanup(life: Lifecycle, cleanup: PluginCleanup): () => void {
		if (!this.current(life)) {
			this.disposeCallback(life, cleanup);
			return () => {};
		}
		life.cleanups.add(cleanup);
		return () => {
			if (life.cleanups.delete(cleanup)) this.disposeCallback(life, cleanup);
		};
	}
	private stop(life: Lifecycle) {
		// Invalidate synchronously BEFORE abort dispatches plugin listeners.
		// An inert activation-error placeholder may be stopped a second time.
		if (this.lives.get(life.id) === life) this.lives.delete(life.id);
		if (life.teardown) return life.teardown;
		life.controller.abort();
		life.views.clear(); life.actions.clear(); life.placements.clear(); life.actionBusy.clear(); life.settings = undefined;
		life.codeBlocks.clear(); life.toolRenderers.clear(); life.questionRenderers.clear(); life.problemRenderers.clear(); life.submissionInterceptors.clear();
		life.notifications.clear(); life.events.clear(); life.resyncs.clear();
		const cleanups = [...life.cleanups].reverse();
		life.cleanups.clear();
		for (const cleanup of cleanups) this.disposeCallback(life, cleanup);
		// Activation may still RETURN a cleanup after abort, and mounts may
		// likewise finish late. Their continuations immediately dispose orphan
		// callbacks and add those promises to this generation's task set.
		const teardown = (async () => {
			await life.activation;
			while (life.tasks.size) await Promise.all([...life.tasks]);
		})();
		life.teardown = teardown;
		this.teardowns.set(life.id, teardown);
		void teardown.then(() => {
			if (this.teardowns.get(life.id) === teardown) this.teardowns.delete(life.id);
		});
		return teardown;
	}
	private async json(url: string, init?: RequestInit): Promise<unknown> {
		const response = await this.host.fetch(url, init);
		const body = await response.json();
		if (!response.ok) throw new Error((body as { error?: string }).error ?? `Request failed (${response.status})`);
		return body;
	}
	async reload(clearError = true) {
		if (this.disposed || this.mutations) return;
		const generation = ++this.requestGeneration;
		try {
			const body = await this.json("/api/plugins") as { plugins: PluginInfo[]; directory: string; conflicts?: { id: string; error: string }[] };
			if (this.disposed || generation !== this.requestGeneration) return;
			this.reconcile(body.plugins);
			this.publish({ directory: body.directory, conflicts: body.conflicts ?? [], loading: false, ...(clearError ? { error: undefined } : {}) });
		} catch (error) {
			if (generation === this.requestGeneration) this.publish({ loading: false, error: message(error) });
		}
	}
	/** Also the test seam for server-truth lifecycle transitions. */
	reconcile(infos: PluginInfo[]) {
		if (this.disposed) return;
		this.infos = infos;
		for (const life of [...this.lives.values()]) {
			const info = infos.find(item => item.id === life.id);
			if (!info?.enabled || info.status !== "active" || !info.manifest?.main || info.revision !== life.revision) this.stop(life);
		}
		for (const info of infos) {
			if (!info.enabled || info.status !== "active" || !info.manifest?.main || this.lives.has(info.id)) continue;
			const life: Lifecycle = {
				id: info.id, revision: info.revision, controller: new AbortController(), cleanups: new Set(),
				activation: Promise.resolve(), tasks: new Set(),
				views: new Map(), actions: new Map(), shortcuts: new Map(), placements: new Map(), actionBusy: new Set(), codeBlocks: new Map(), toolRenderers: new Map(), questionRenderers: new Map(), problemRenderers: new Map(), submissionInterceptors: new Map(),
				notifications: new Set(), events: new Set(), resyncs: new Set(), phase: "loading",
			};
			this.cleanupErrors.delete(info.id);
			this.lives.set(info.id, life);
			const previousTeardown = this.teardowns.get(info.id);
			// Store the task before executing ANY plugin code (even styles can
			// throw). Serialization is per package, never a window-wide queue.
			life.activation = Promise.resolve().then(async () => {
				await previousTeardown;
				if (!this.current(life)) return;
				await this.activate(info, life);
			});
		}
		this.publish();
	}
	private async activate(info: PluginInfo, life: Lifecycle) {
		const manifest = info.manifest!;
		const owners = new WeakMap<object, Map<string, () => void>>();
		const register = <T>(map: Map<string, T>, key: string, item: T, release?: () => void) => {
			if (!this.current(life)) return () => {};
			let registrations = owners.get(map);
			if (!registrations) { registrations = new Map(); owners.set(map, registrations); }
			const off = () => {
				if (registrations.get(key) !== off) return;
				registrations.delete(key);
				map.delete(key);
				release?.();
				this.publish();
			};
			registrations.set(key, off);
			map.set(key, item);
			this.publish();
			return off;
		};
		const rejectRenderer = (text: string): never => {
			const error = new Error(text);
			this.report(life, error);
			throw error;
		};
		const registerRenderer = <T extends PluginCodeBlockRenderer | PluginToolRenderer>(
			map: Map<string, PluginRendererRegistration<T>>, renderer: T, kind: "language" | "toolName",
		) => {
			if (!this.current(life)) return () => {};
			const key = kind === "language" ? (renderer as PluginCodeBlockRenderer).language : (renderer as PluginToolRenderer).toolName;
			const reserved = kind === "language" ? this.host.reservedCodeBlockLanguages : this.host.reservedToolNames;
			if (reserved?.includes(key)) rejectRenderer(`Plugin renderer ${kind} is reserved by the host: ${key}`);
			for (const owner of this.lives.values()) {
				const registrations = kind === "language" ? owner.codeBlocks : owner.toolRenderers;
				const previous = registrations.get(key);
				if (!previous) continue;
				registrations.delete(key);
				for (const off of this.rendererMounts.get(previous) ?? []) off();
			}
			const registration: PluginRendererRegistration<T> = Object.freeze({ pluginId: life.id, renderer });
			const mounts = new Set<() => void>();
			this.rendererMounts.set(registration, mounts);
			return register(map, key, registration, () => { for (const off of mounts) off(); });
		};
		const listen = <T>(set: Set<T>, listener: T) => {
			if (!this.current(life)) return () => {};
			set.add(listener);
			return () => { set.delete(listener); };
		};
		let settingsOwner: object | undefined;
		const registerSettings = ((settings: PluginSettingsRegistration) => {
			if (!this.current(life)) return typeof settings === "function" ? () => {} : { update() {}, dispose() {} };
			const owner = {};
			settingsOwner = owner;
			life.settings = settings; this.publish();
			const dispose = () => {
				if (settingsOwner !== owner) return;
				settingsOwner = undefined;
				life.settings = undefined; this.publish();
			};
			if (typeof settings === "function") return dispose;
			return {
				update: (next: Partial<import("@/src/core/plugin-ui").PluginSettingsSchema>) => {
					if (settingsOwner !== owner || !this.current(life)) return;
					life.settings = { ...life.settings as import("@/src/core/plugin-ui").PluginSettingsSchema, ...next };
					this.publish();
				},
				dispose,
			};
		}) as PluginFrontendContext["registerSettings"];
		const interceptorCleanups = new Map<string, () => void>();
		const thisManager = this;
		let ui: import("@/src/core/plugin-ui").PluginUi | undefined;
		const context: PluginFrontendContext = {
			manifest, signal: life.controller.signal,
			cleanup: cleanup => { this.addCleanup(life, cleanup); },
			registerView: view => register(life.views, view.id, view),
			registerAction: action => {
				if (!this.current(life)) return () => {};
				const key = action.id;
				if (action.shortcut !== undefined) life.shortcuts.set(key, preparePluginShortcut(action.shortcut));
				else life.shortcuts.delete(key);
				return register(life.actions, key, action, () => life.shortcuts.delete(key));
			},
			placeAction: placement => register(life.placements, placement.id, placement),
			refreshActions: () => { if (this.current(life)) this.publish(); },
			refreshSubmissions: () => { if (this.current(life)) this.publish(); },
			registerSubmissionInterceptor: (definition: PluginSubmissionInterceptor) => {
				if (!this.current(life)) return () => {};
				const validated = preparePluginSubmissionInterceptor(definition);
				const interceptor = Object.freeze({ ...validated, intercept: definition.intercept.bind(definition), ...(definition.hasPendingInput ? { hasPendingInput: definition.hasPendingInput.bind(definition) } : {}) });
				interceptorCleanups.get(interceptor.id)?.();
				const controller = new AbortController();
				const abort = () => controller.abort();
				life.controller.signal.addEventListener("abort", abort, { once: true });
				const registration: SubmissionInterceptorRegistration = Object.freeze({ pluginId: life.id, pluginName: manifest.name, interceptor, signal: controller.signal,
					isCurrent: () => this.current(life) && life.submissionInterceptors.get(interceptor.id) === registration,
					report: (error: unknown) => this.report(life, error),
				});
				const off = () => {
					if (life.submissionInterceptors.get(interceptor.id) !== registration) return;
					interceptorCleanups.delete(interceptor.id);
					life.submissionInterceptors.delete(interceptor.id);
					controller.abort();
					life.controller.signal.removeEventListener("abort", abort);
					this.publish();
				};
				interceptorCleanups.set(interceptor.id, off);
				life.submissionInterceptors.set(interceptor.id, registration); this.publish();
				return off;
			},
			get ui() {
				if (!ui) {
					if (!thisManager.host.createUi) throw new Error("Plugin UI host is unavailable");
					ui = thisManager.host.createUi({ signal: life.controller.signal, pluginId: life.id, onError: error => thisManager.report(life, error) });
				}
				return ui;
			},
			registerCodeBlock: renderer => registerRenderer(life.codeBlocks, renderer, "language"),
			registerToolRenderer: renderer => registerRenderer(life.toolRenderers, renderer, "toolName"),
			registerQuestionRenderer: renderer => register(life.questionRenderers, renderer.id, Object.freeze({ pluginId: life.id, renderer: {
				id: renderer.id, supportedContractVersions: renderer.supportedContractVersions,
				mountAnswerEditor: (container, props) => renderer.mountAnswerEditor(container, props),
				...(renderer.mountQuestion ? { mountQuestion: (container, context) => renderer.mountQuestion!(container, context) } : {}),
				...(renderer.mountAnswered ? { mountAnswered: (container, context) => renderer.mountAnswered!(container, context) } : {}),
			} } satisfies QuestionRendererRegistration)),
			registerProblemRenderer: renderer => register(life.problemRenderers, renderer.id, Object.freeze({ pluginId: life.id, renderer: {
				id: renderer.id, supportedContractVersions: renderer.supportedContractVersions,
				mountSubmissionEditor: (container, props) => renderer.mountSubmissionEditor(container, props),
				...(renderer.mountSubmitted ? { mountSubmitted: (container, context) => renderer.mountSubmitted!(container, context) } : {}),
			} } satisfies ProblemRendererRegistration)),
			registerSettings,
			call: async <T>(operation: string, input?: unknown) => {
				if (!this.current(life)) throw new Error("Plugin is no longer active");
				const body = await this.json(`/api/plugins/${encodeURIComponent(info.id)}/call`, {
					method: "POST", headers: { "content-type": "application/json" },
					body: JSON.stringify({ operation, ...(input === undefined ? {} : { input }) }), signal: life.controller.signal,
				}) as { result: T };
				if (!this.current(life)) throw new Error("Plugin is no longer active");
				return body.result;
			},
			documents: {
				toMarkdown: async (file, options) => {
					const signal = options?.signal ? AbortSignal.any([life.controller.signal, options.signal]) : life.controller.signal;
					const requireCurrent = () => {
						if (!this.current(life)) throw new Error("Plugin is no longer active");
						signal.throwIfAborted();
					};
					requireCurrent();
					if (!(file instanceof File)) throw new TypeError("Document conversion requires a File");
					const form = new FormData(); form.append("file", file);
					try {
						const result = await this.json(`/api/plugins/${encodeURIComponent(info.id)}/documents/markdown`, {
							method: "POST", body: form, signal,
						}) as Awaited<ReturnType<PluginFrontendContext["documents"]["toMarkdown"]>>;
						requireCurrent();
						return result;
					} catch (error) { requireCurrent(); throw error; }
				},
			},
			onNotification: listener => listen(life.notifications, listener),
			onAppEvent: listener => listen(life.events, listener),
			onResync: listener => listen(life.resyncs, listener),
			app: {
				pathname: () => this.host.pathname(),
				openHome: () => { if (this.current(life)) this.host.navigate("/"); },
				openSession: id => { if (this.current(life)) this.host.navigate(`/chat/${encodeURIComponent(id)}`); },
				openView: id => { if (this.current(life)) this.host.navigate(pluginViewPath(info.id, id)); },
				openSettings: () => { if (this.current(life)) this.host.openSettings?.(info.id); },
			},
		};
		try {
			if (manifest.styles && this.host.style) {
				this.addCleanup(life, this.host.style(pluginAssetUrl(info, manifest.styles), () => this.report(life, new Error("Plugin stylesheet could not be loaded"))));
			}
			const frontend = await this.host.importModule(pluginAssetUrl(info, manifest.main!));
			if (!this.current(life)) return;
			if (typeof frontend.activate !== "function") throw new Error("Plugin frontend must export activate(context)");
			const cleanup = await frontend.activate(context);
			if (typeof cleanup === "function") this.addCleanup(life, cleanup);
			if (!this.current(life)) return;
			life.phase = "active"; this.publish();
		} catch (error) {
			if (!this.current(life)) return;
			// A failed activation is not retried on every SSE/refetch. Keep an
			// inert error generation until explicitly disabled or revised.
			this.stop(life);
			life.phase = "error"; life.error = message(error);
			this.lives.set(life.id, life); this.publish();
		}
	}
	async setEnabled(id: string, enabled: boolean) {
		if (this.disposed || this.pending.has(id)) return;
		this.pending.add(id); this.mutations++; this.requestGeneration++;
		if (!enabled) this.reconcile(this.infos.map(info => info.id === id ? { ...info, enabled: false, status: "disabled" } : info));
		this.publish({ error: undefined });
		try {
			await this.json(`/api/plugins/${encodeURIComponent(id)}`, {
				method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled }),
			});
		} catch (error) { this.publish({ error: message(error) }); }
		finally {
			this.requestGeneration++; this.pending.delete(id); this.mutations--;
			this.publish(); await this.reload(false);
		}
	}
	async refresh() {
		if (this.disposed || this.snapshot.refreshing || this.mutations) return;
		this.mutations++; this.requestGeneration++;
		this.publish({ refreshing: true, error: undefined });
		try { await this.json("/api/plugins", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "refresh" }) }); }
		catch (error) { this.publish({ error: message(error) }); }
		finally {
			this.requestGeneration++; this.mutations--; this.publish({ refreshing: false }); await this.reload(false);
		}
	}
	private deliver<T>(life: Lifecycle, listeners: Set<(event: T) => void>, event: T) {
		for (const listener of [...listeners]) {
			if (!this.current(life)) break;
			try { void Promise.resolve(listener(event)).catch(error => this.report(life, error)); }
			catch (error) { this.report(life, error); }
		}
	}
	notify(event: PluginNotification) {
		const life = this.lives.get(event.pluginId);
		if (life) this.deliver(life, life.notifications, event);
	}
	appEvent(event: ServerEvent) {
		// Plugin messages have their own scoped channel, not a second delivery
		// through onAppEvent (nor a cross-plugin notification leak).
		if (event.type === "plugin-message") return;
		for (const life of this.lives.values()) this.deliver(life, life.events, event);
	}
	resync() {
		void this.reload();
		for (const life of this.lives.values()) {
			for (const listener of [...life.resyncs]) {
				if (!this.current(life)) break;
				try { void Promise.resolve(listener()).catch(error => this.report(life, error)); }
				catch (error) { this.report(life, error); }
			}
		}
	}
	/** Route-keyed readers cannot expose retained/hidden pages or stale cleanup. */
	registerShortcutPage(pathname: string, read: () => PluginPageActionContext | undefined) {
		const entry = { read };
		this.shortcutPages.set(pathname, entry);
		return () => { if (this.shortcutPages.get(pathname) === entry) this.shortcutPages.delete(pathname); };
	}
	shortcutPageContext(): PluginPageActionContext | undefined {
		if (this.disposed) return;
		const pathname = this.host.pathname(), page = this.shortcutPages.get(pathname);
		if (page) return page.read();
		// A session/plugin page must supply its actual context, never a guessed one.
		if (/^\/(chat|plugins)\//.test(pathname) && pathname !== "/chat/new") return;
		return { surface: "app", pathname };
	}
	async runAction(id: string, action: PluginAction, context: PluginActionContext | (() => PluginActionContext | undefined)) {
		await this.startAction(id, action, context);
	}
	/** Synchronous admission lets the keyboard claim only an invoked action. */
	tryRunAction(id: string, action: PluginAction, context: () => PluginActionContext | undefined): boolean {
		return this.startAction(id, action, context) !== undefined;
	}
	private startAction(id: string, action: PluginAction, context: PluginActionContext | (() => PluginActionContext | undefined)): Promise<void> | undefined {
		const life = this.lives.get(id);
		if (!life || !this.current(life) || life.actions.get(action.id) !== action || life.actionBusy.has(action)) return;
		try {
			const captured = typeof context === "function" ? context() : context;
			if (!captured || (typeof action.disabled === "function" ? action.disabled(captured) : action.disabled)) return;
			life.actionBusy.add(action);
			return (async () => {
				try { this.publish(); await action.run(captured); }
				catch (error) { this.report(life, error); }
				finally { if (life.actionBusy.delete(action) && this.current(life)) this.publish(); }
			})();
		} catch (error) { this.report(life, error); }
	}
	captureSubmissionInterceptors(): readonly SubmissionInterceptorRegistration[] {
		return Object.freeze([...this.lives.values()].filter(life => this.current(life)).flatMap(life => [...life.submissionInterceptors.values()]).sort(orderSubmissionInterceptors));
	}
	hasPendingSubmissionInput(target: PluginSubmissionTarget): boolean {
		let pending = false;
		const frozen = copyPluginSubmissionTarget(target);
		for (const owner of this.captureSubmissionInterceptors()) {
			try { if (owner.interceptor.hasPendingInput?.(frozen) === true) pending = true; this.submissionPredicateErrors.delete(owner); }
			catch (error) {
				// Readiness is queried during render. Report after render, and do
				// not make one consistently failing predicate a render loop.
				if (this.submissionPredicateErrors.get(owner) !== message(error)) {
					this.submissionPredicateErrors.set(owner, message(error));
					queueMicrotask(() => { if (owner.isCurrent()) owner.report(error); });
				}
			}
		}
		return pending;
	}
	getCodeBlock(language: string): CodeBlockRegistration | undefined {
		for (const life of this.lives.values()) {
			const registration = life.codeBlocks.get(language);
			if (this.current(life) && registration) return registration;
		}
	}
	getToolRenderer(toolName: string): ToolRendererRegistration | undefined {
		for (const life of this.lives.values()) {
			const registration = life.toolRenderers.get(toolName);
			if (this.current(life) && registration) return registration;
		}
	}
	/** Bind a renderer mount to the registration as well as its activation.
	 * Unregistering aborts these mounts immediately, not just after React renders. */
	mountRenderer(registration: CodeBlockRegistration | ToolRendererRegistration, mount: PluginMount, container: HTMLElement, onError: (error: string) => void): () => void {
		const isRegistered = () => "language" in registration.renderer
			? this.getCodeBlock(registration.renderer.language) === registration
			: this.getToolRenderer(registration.renderer.toolName) === registration;
		if (!isRegistered()) return () => {};
		const mounts = this.rendererMounts.get(registration)!;
		const off = this.mount(registration.pluginId, (child, signal) => {
			if (isRegistered()) return mount(child, signal);
		}, container, onError);
		const release = () => { mounts.delete(release); off(); };
		mounts.add(release);
		return release;
	}
	/** Each mount gets a private child. A late cleanup can never erase a new
	 * view's DOM, including when navigating away and immediately back. */
	mount(id: string, mount: PluginMount, container: HTMLElement, onError: (error: string) => void): () => void {
		const life = this.lives.get(id);
		if (!life || !this.current(life)) return () => {};
		let alive = true;
		const controller = new AbortController();
		let returned: PluginCleanup | undefined;
		const child = container.ownerDocument.createElement("div");
		child.className = "min-h-0 min-w-0 flex-1";
		container.appendChild(child);
		const off = this.addCleanup(life, () => {
			alive = false; controller.abort(); child.remove();
			if (returned) { const cleanup = returned; returned = undefined; this.disposeCallback(life, cleanup); }
		});
		// Deferring to a microtask makes StrictMode's probe an inert mount.
		this.track(life, Promise.resolve().then(async () => {
			if (!alive || !this.current(life)) return;
			try {
				const cleanup = await mount(child, controller.signal);
				if (typeof cleanup === "function") {
					if (!alive || !this.current(life)) this.disposeCallback(life, cleanup);
					else returned = cleanup;
				}
			} catch (error) {
				if (alive && this.current(life)) { onError(message(error)); this.report(life, error); off(); }
			}
		}));
		return off;
	}
	/** Invalidation is immediate; callers may also await cooperative teardown. */
	dispose(): Promise<void> {
		if (!this.disposed) {
			this.disposed = true; this.requestGeneration++;
			this.shortcutPages.clear();
			for (const life of [...this.lives.values()]) this.stop(life);
			this.listeners.clear();
		}
		return Promise.all([...this.teardowns.values()]).then(() => {});
	}
}
