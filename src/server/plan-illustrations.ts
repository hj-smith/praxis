import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import { connectionBackgroundAllowed, isSubscriptionProvider } from "../agent/subscription-connections.ts";
import { isModelQuotaError } from "../agent/quota-backup.ts";
import type { RunIllustrate } from "../agent/tools/illustrate.ts";
import { derivePlanStatusesLh, type ChatRecord, type PlanToolResult, type PlanVisual } from "../core/contracts.ts";
import { emit } from "../core/events.ts";
import { readModelServices, serviceModelPolicy } from "../core/model-services.ts";
import type { LhMessage } from "../core/native-messages.ts";
import { phaseAt3Lh } from "../core/phases.ts";
import type { UserSettings } from "../core/settings.ts";
import { resolveRoleSpec } from "../core/settings-resolution.ts";
import type { IllustrateItem } from "../core/visual-blocks.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { drawPlanDiagram, runIllustrate, savePreparedFigure } from "./illustrate.ts";
import { renderScienceFallback } from "./science-figure-fallback.ts";
import { stores } from "./stores.ts";

const enabled = (settings: UserSettings | null) => settings?.agent?.tools?.visual !== false && settings?.agent?.predictPrep !== false;
const localeOf = (visual: PlanVisual) => /[\u3400-\u9fff]/.test(visual.caption) ? "zh-CN" : "en";

// No image endpoint (including localhost proxies) proves zero marginal
// cost. Only run an already configured subscription with background consent,
// or render a supplied diagram locally without contacting any provider.
function diagramSpec(settings: UserSettings | null, allowed: typeof connectionBackgroundAllowed) {
	const services = readModelServices(settings);
	const spec = services.defaults.visual ?? resolveRoleSpec("visualMaker", settings);
	return spec && isSubscriptionProvider(spec.provider) && serviceModelPolicy(services, spec.provider, spec.id).available &&
		allowed(spec.provider) ? spec : undefined;
}

export function createPlanIllustrations({
	dir = PATHS.illustrations,
	getChat = stores.chatStore.getChat,
	readSettings = stores.settingsStore.readSettings,
	allowed = connectionBackgroundAllowed,
	draw = drawPlanDiagram,
	notify = (chatId: string) => emit("record-changed", { chatId }),
} = {}) {
	const jobs = new Map<string, Promise<void>>();
	function mode() {
		const settings = readSettings();
		if (!enabled(settings)) return "off";
		return diagramSpec(settings, allowed) ? "background" : "local";
	}
	const index = path.join(dir, "plans");
	function key(chatId: string, visual: PlanVisual) {
		// Rewrites and repeated nodes can reuse the same drawing, even with
		// different captions. An edited brief or language needs a new asset.
		return createHash("sha256").update(JSON.stringify([
			chatId, localeOf(visual), visual.svg || visual.prompt,
		])).digest("hex");
	}
	function cached(chatId: string, visual: PlanVisual): IllustrateItem | undefined {
		const file = path.join(index, key(chatId, visual) + ".json");
		if (!existsSync(file)) return;
		try {
			const item = JSON.parse(readFileSync(file, "utf8")) as IllustrateItem;
			if (/^prepared_[a-f0-9]{24}$/.test(item.id) && existsSync(path.join(dir, item.id + ".png")) &&
				existsSync(path.join(dir, item.id + ".json"))) return { ...item, caption: visual.caption };
		} catch (error) {
			console.warn("[plan illustration] unreadable cache entry", error);
		}
	}

	// One serial queue per lesson. Re-read the map and permissions before
	// each dispatch, including after a slow call or a mid-lesson rewrite.
	async function prepare(chatId: string) {
		const attempted = new Set<string>();
		let quotaExhausted = false;
		for (;;) {
			const chat = getChat(chatId);
			const tree = chat?.tree;
			if (!chat || chat.trashedAt || chat.kind === "practice" || !tree?.visuals?.length ||
				phaseAt3Lh(chat.messages) !== "teach") return;
			const settings = readSettings();
			if (!enabled(settings)) return;
			const current = derivePlanStatusesLh(tree, chat.messages).current;
			const spec = quotaExhausted ? undefined : diagramSpec(settings, allowed);
			const visuals = tree.visuals;
			const missing = (v: PlanVisual) => Boolean(v.svg || spec) && !attempted.has(key(chatId, v)) && !cached(chatId, v);
			const visual = visuals.find((v) => v.nodeId === current && missing(v)) ?? visuals.find(missing);
			if (!visual) return;
			const hash = key(chatId, visual);
			attempted.add(hash);
			try {
				const locale = localeOf(visual);
				let svg = visual.svg;
				if (!svg) {
					if (!spec) continue;
					svg = await draw(visual.prompt, locale, spec);
				}
				const asset = await renderScienceFallback({ kind: "diagram", svg, caption: visual.caption }, locale);
				if (!asset) throw new Error("Invalid diagram");
				const fresh = getChat(chatId);
				if (!fresh || fresh.trashedAt || !enabled(readSettings())) return;
				if (!fresh.tree?.visuals?.some((v) => key(chatId, v) === hash)) continue;
				const item = savePreparedFigure(asset, dir);
				mkdirSync(index, { recursive: true });
				writeFileAtomicSync(path.join(index, hash + ".json"), JSON.stringify(item));
				notify(chatId);
			} catch (error) {
				// A later teaching turn can retry. Never cache failures or
				// run an automatic fallback on a different provider.
				const message = error instanceof Error ? error.message : String(error);
				if (isModelQuotaError(message)) quotaExhausted = true;
				console.warn("[plan illustration]", visual.nodeId, message);
			}
		}
	}

	function kick(chat: ChatRecord): Promise<void> | undefined {
		if (!chat.tree?.visuals?.length) return;
		const active = jobs.get(chat.id);
		if (active) return active;
		const job = new Promise<void>((resolve) => setImmediate(resolve))
			.then(() => prepare(chat.id))
			.catch((error) => console.warn("[plan illustration]", error))
			.finally(() => jobs.delete(chat.id));
		jobs.set(chat.id, job);
		return job;
	}

	function forTeacher(chat: ChatRecord): RunIllustrate {
		const planned = (nodeId: string) => {
			const visual = getChat(chat.id)?.tree?.visuals?.find((v) => v.nodeId === nodeId);
			return visual && enabled(readSettings()) ? cached(chat.id, visual) : undefined;
		};
		const run: RunIllustrate = async (input) => {
			// A teacher repeating the original brief cannot accidentally
			// start a second, potentially billable image job.
			if (input.mode === "generate") {
				const visual = getChat(chat.id)?.tree?.visuals?.find((v) => v.prompt === input.promptOrQuery);
				if (visual) {
					const item = planned(visual.nodeId);
					return item ? [item] : [];
				}
			}
			return runIllustrate(input);
		};
		run.planned = planned;
		if (chat.tree?.visuals?.length && enabled(readSettings())) {
			run.readyNodes = chat.tree.visuals.filter((v) => cached(chat.id, v)).map((v) => v.nodeId);
		}
		return run;
	}

	// Read-time only. The availability of an illustration must not edit the
	// learner's history, invalidate an answer or create a fake model turn.
	function forView(chat: ChatRecord): LhMessage[] {
		// Preserve earlier cards if a later plan no longer needs any.
		const hasManifest = chat.tree?.visuals?.length || chat.messages.some((m) =>
			m.role === "toolResult" && m.toolName === "plan_init" && (m.details as PlanToolResult | undefined)?.tree?.visuals?.length);
		if (!hasManifest || !enabled(readSettings())) return chat.messages;
		return chat.messages.map((message) => {
			if (message.role !== "toolResult" || message.toolName !== "plan_init" || message.isError) return message;
			if (!message.details || typeof message.details !== "object" || Array.isArray(message.details)) return message;
			const result = message.details as unknown as PlanToolResult;
			if (!result?.ok || !result.tree?.visuals?.length) return message;
			const prepared = result.tree.visuals.flatMap((v) => {
				const item = cached(chat.id, v);
				return item ? [{ nodeId: v.nodeId, item: { ...item } }] : [];
			});
			return prepared.length ? { ...message, details: { ...message.details, prepared } } : message;
		});
	}

	return { kick, forTeacher, forView, mode };
}

export const planIllustrations = createPlanIllustrations();
