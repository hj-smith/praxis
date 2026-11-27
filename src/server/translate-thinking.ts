import { translationChunks } from "../core/translation-chunks.ts";
import "./keys.ts";
import { createHash } from "node:crypto";
import { Agent } from "@earendil-works/pi-agent-core";
import { purposeDefault } from "./model-service-runtime.ts";
import { APP_IDENTITY, piEngineForSpec } from "../agent/models.ts";
import "./stores.ts";

const translationCache = new Map<string, string>();
const MAX_CACHE_ENTRIES = 256;

export interface TranslateThinkingRequest {
	text: string;
	targetLocale: "zh-CN" | "en";
}

function cacheKey(text: string, targetLocale: string): string {
	return `${targetLocale}:${createHash("sha256").update(text).digest("hex").slice(0, 24)}`;
}

async function translateChunk(
	input: TranslateThinkingRequest,
): Promise<{ translated: string; cached: boolean }> {
	const trimmed = input.text.trim();
	if (!trimmed) return { translated: "", cached: true };
	const key = cacheKey(trimmed, input.targetLocale);
	const hit = translationCache.get(key);
	if (hit !== undefined) return { translated: hit, cached: true };

	const spec = purposeDefault("translation") ?? {
		provider: "custom", id: "auto/deepseek-v4.1-flash", thinkingLevel: "minimal" as const,
	};
	const engine = piEngineForSpec(spec, false);
	const targetLabel = input.targetLocale === "zh-CN" ? "Simplified Chinese (简体中文)" : "English";
	const systemPrompt = [
		`You are a precise technical translator for an AI tutor's internal reasoning trace.`,
		`Translate the user-supplied reasoning text faithfully into natural, idiomatic ${targetLabel}.`,
		`Rules:`,
		`1. Preserve all Markdown structure, numbered lists, line breaks, and every LaTeX formula ($...$, $$...$$) or chemical/math symbol verbatim.`,
		`2. Keep proposition names or quoted Chinese/domain terms accurate and natural.`,
		`3. Output ONLY the translated Markdown text — no preamble, no code fences wrapping the whole reply, no commentary.`,
	].join("\n");

	const agent = new Agent({
		identity: APP_IDENTITY,
		initialState: {
			systemPrompt,
			model: engine.model,
			thinkingLevel: engine.level,
			tools: [],
			messages: [],
		},
		streamFn: engine.streamFn,
		finishTurn: () => ({ action: "end" }),
	});

	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			agent.prompt({
				role: "user",
				timestamp: Date.now(),
				content: trimmed,
			}),
			new Promise<never>((_, reject) =>
				timer = setTimeout(() => {
					try {
						agent.abort();
					} catch {
						// Ignore abort error
					}
					reject(new Error("Translation timed out"));
				}, 60_000),
			),
		]);
	} finally {
		clearTimeout(timer);
	}

	const last = agent.state.messages.findLast((m) => m.role === "assistant");
	if (last?.role === "assistant" && ["length", "error", "aborted"].includes(last.stopReason)) throw new Error("Incomplete translation; please retry");
	const raw = last && Array.isArray(last.content)
		? last.content
			.filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
			.map((b) => b.text)
			.join("\n")
			.trim()
		: "";

	if (!raw) throw new Error("Empty translation response");
	if (translationCache.size >= MAX_CACHE_ENTRIES) {
		const oldest = translationCache.keys().next().value;
		if (oldest) translationCache.delete(oldest);
	}
	translationCache.set(key, raw);
	return { translated: raw, cached: false };
}

/** Direct API callers also get the full text, never a silently truncated prefix. */
export async function translateThinkingText(input: TranslateThinkingRequest): Promise<{ translated: string; cached: boolean }> {
	const chunks = translationChunks(input.text.trim());
	const results: { translated: string; cached: boolean }[] = [];
	for (const text of chunks) results.push(await translateChunk({ ...input, text }));
	return { translated: results.map(r => r.translated).join("\n\n"), cached: results.every(r => r.cached) };
}

export async function translateThinkingResponse(req: Request): Promise<Response> {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	const payload = body as Partial<TranslateThinkingRequest> | null;
	if (
		!payload ||
		typeof payload.text !== "string" ||
		(payload.targetLocale !== "zh-CN" && payload.targetLocale !== "en")
	) {
		return Response.json({ error: "Requires text and targetLocale ('zh-CN' | 'en')" }, { status: 400 });
	}
	try {
		const result = await translateThinkingText({
			text: payload.text,
			targetLocale: payload.targetLocale,
		});
		return Response.json({ ok: true, ...result });
	} catch (err) {
		return Response.json(
			{ ok: false, error: err instanceof Error ? err.message : "Translation failed" },
			{ status: 502 },
		);
	}
}
