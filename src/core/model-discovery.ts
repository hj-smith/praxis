/**
 * Pure capability-based model discovery & equivalence helpers.
 * No hardcoded gateway route constants — all selection derives from
 * discovered / cached model capabilities, model names, and user settings.
 */

export interface DiscoverableModel {
	provider: string;
	id: string;
	name?: string;
	image?: boolean;
	imageOutput?: boolean;
	reasoning?: boolean;
	offline?: boolean;
	context?: number;
	type?: string;
}

const IMAGE_GENERATION_RE =
	/(?:^|[/._-])(gpt-image|image|imagen|dall-e|flux|banana|ideogram|recraft|sdxl|stable-diffusion|midjourney|kolors|cogview|wanx|seedream)(?:$|[/._-\d])/i;

const NON_TEXT_CHAT_RE =
	/(?:^|[/._-])(stt|tts|speech|whisper|audio|embed|embedding|rerank|moderation)(?:$|[/._-\d])/i;

const LIGHTWEIGHT_MODEL_RE =
	/(?:^|[/._-])(flash|mini|lite|fast|haiku|nano|small|luna|free)(?:$|[/._-\d])/i;

const SEARCH_CAPABLE_MODEL_RE =
	/(?:^|[/._-])(search|web|online|perplexity|sonar|grok)(?:$|[/._-\d])/i;

const QUANTIZED_LOCAL_MODEL_RE =
	/(?:^|[/._-])(q[2-8](?:_[0k]|_k)?|iq[1-4]|bf16|fp16|gguf|abliterated|heretic)(?:$|[/._-])/i;

const ROUTING_ALIAS_PREFIX_RE = /^(?:auto|group)\//i;

/**
 * Strip the leading provider/channel prefix (e.g. `channel-a/x` or `channel-b/x` → `x`)
 * so alternate channel spellings of the same underlying model match as equivalents.
 */
export function canonicalModelId(id: string): string {
	const trimmed = id.trim();
	const slash = trimmed.indexOf("/");
	return (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).toLowerCase();
}

export function sameCanonicalModel(aId: string, bId: string): boolean {
	const ca = canonicalModelId(aId);
	return Boolean(ca) && ca === canonicalModelId(bId);
}

/** True when a model advertises image output capability or is named as an image generation model. */
export function isImageGenerationModel(
	model: Pick<DiscoverableModel, "id" | "name" | "imageOutput">,
): boolean {
	if (model.imageOutput === true) return true;
	const base = canonicalModelId(model.id);
	if (!base || NON_TEXT_CHAT_RE.test(model.id)) return false;
	return IMAGE_GENERATION_RE.test(base) || IMAGE_GENERATION_RE.test(model.id);
}

/** True when a model is suitable for text chat/completion tasks (excludes audio, embeddings, image-gen). */
export function isTextChatModel(
	model: Pick<DiscoverableModel, "id" | "name" | "imageOutput" | "type">,
): boolean {
	if (!model.id?.trim()) return false;
	if (model.type && model.type !== "chat") return false;
	if (NON_TEXT_CHAT_RE.test(model.id)) return false;
	if (isImageGenerationModel(model)) return false;
	return true;
}

/** True when the model ID looks like a locally quantized weight rather than a hosted cloud model. */
export function isQuantizedLocalModel(id: string): boolean {
	return QUANTIZED_LOCAL_MODEL_RE.test(id);
}

/** Lower rank = preferred for lightweight auxiliary / backup text tasks. */
export function lightweightTextRank(model: Pick<DiscoverableModel, "id" | "offline">): number {
	let rank = 30;
	if (model.offline) rank += 50;
	if (isQuantizedLocalModel(model.id)) rank += 40;
	else if (ROUTING_ALIAS_PREFIX_RE.test(model.id)) rank -= 5;
	else if (LIGHTWEIGHT_MODEL_RE.test(model.id)) rank -= 15;
	return rank;
}

/** Lower rank = preferred for web-search-enabled research via `/responses`. */
export function webResearchModelRank(model: Pick<DiscoverableModel, "id" | "offline">): number {
	let rank = 30;
	if (model.offline) rank += 60;
	if (isQuantizedLocalModel(model.id)) rank += 80;
	else if (SEARCH_CAPABLE_MODEL_RE.test(model.id)) rank -= 20;
	else if (LIGHTWEIGHT_MODEL_RE.test(model.id)) rank -= 10;
	else if (ROUTING_ALIAS_PREFIX_RE.test(model.id)) rank -= 5;
	return rank;
}

/** Lower rank = preferred for image generation. */
export function imageGenerationModelRank(
	model: Pick<DiscoverableModel, "id" | "imageOutput" | "offline">,
): number {
	let rank = 30;
	if (model.offline) rank += 50;
	if (model.imageOutput === true) rank -= 15;
	if (/gpt-image/i.test(model.id)) rank -= 10;
	else if (/imagen|flux|dall-e/i.test(model.id)) rank -= 5;
	return rank;
}

/**
 * Given a preferred model `(provider, id)` and the live/cached pool, return an ordered
 * candidate list that:
 * 1. Keeps the exact preferred route first when it is online/listed;
 * 2. When the exact route is missing/offline but an equivalent channel spelling
 *    (`sameCanonicalModel`, e.g. `channel-b/x` when `channel-a/x` vanished) is online,
 *    promotes the online equivalent first and keeps the preferred spelling after it;
 * 3. Always appends remaining online equivalent spellings right after the primary pick
 *    so runtime failover transparently switches between equivalent channels.
 */
export function expandEquivalentModelRoutes<T extends { provider: string; id: string; offline?: boolean }>(
	preferred: { provider: string; id: string },
	pool: readonly T[],
	options?: { sameProviderOnly?: boolean; includePreferredWhenMissing?: boolean },
): Array<{ provider: string; id: string; offline?: boolean }> {
	const sameProviderOnly = options?.sameProviderOnly ?? false;
	const includePreferredWhenMissing = options?.includePreferredWhenMissing ?? true;
	const exact = pool.find((m) => m.provider === preferred.provider && m.id === preferred.id);
	const equivalents = pool
		.filter(
			(m) =>
				(!sameProviderOnly || m.provider === preferred.provider) &&
				!(m.provider === preferred.provider && m.id === preferred.id) &&
				sameCanonicalModel(m.id, preferred.id),
		)
		.sort((a, b) => Number(Boolean(a.offline)) - Number(Boolean(b.offline)) || a.id.localeCompare(b.id));

	const onlineEquivalents = equivalents.filter((m) => !m.offline);
	const offlineEquivalents = equivalents.filter((m) => m.offline);
	const out: Array<{ provider: string; id: string; offline?: boolean }> = [];
	const seen = new Set<string>();
	const push = (item: { provider: string; id: string; offline?: boolean }) => {
		const key = `${item.provider}:${item.id}`;
		if (seen.has(key)) return;
		seen.add(key);
		out.push(item);
	};

	if (exact && !exact.offline) {
		push(exact);
		for (const eq of onlineEquivalents) push(eq);
		for (const eq of offlineEquivalents) push(eq);
	} else {
		for (const eq of onlineEquivalents) push(eq);
		if (exact) push(exact);
		else if (includePreferredWhenMissing) push({ provider: preferred.provider, id: preferred.id, offline: true });
		for (const eq of offlineEquivalents) push(eq);
	}
	return out;
}

/** Human-friendly display label derived purely from any model ID without hardcoded route tables. */
export function formatDynamicModelLabel(modelId: string): string {
	const raw = modelId.trim();
	if (!raw) return "";
	const slash = raw.indexOf("/");
	const stripped = slash >= 0 ? raw.slice(slash + 1) : raw;
	return stripped
		.split("-")
		.filter(Boolean)
		.map((part) => {
			if (/^gpt$/i.test(part)) return "GPT";
			if (/^dall$/i.test(part)) return "DALL";
			if (/^sdxl$/i.test(part)) return "SDXL";
			if (/^ai$/i.test(part)) return "AI";
			if (/^[0-9.]+$/.test(part)) return part;
			return part[0]!.toUpperCase() + part.slice(1);
		})
		.join(" ");
}
