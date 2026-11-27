import "./keys.ts";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { PATHS } from "../../config.ts";
import { CLAUDE_CODE_PROVIDER } from "../core/contracts/claude-code.ts";
import { resolveSlot } from "../core/settings-resolution.ts";
import type { UserSettings } from "../core/settings.ts";
import {
	sanitizeInlineSvg,
	type IllustrateInput,
	type IllustrateItem,
} from "../core/visual-blocks.ts";
import { APP_IDENTITY, piEngineForSpec, piModels } from "../agent/models.ts";
import { readModelServices } from "../core/model-services.ts";
import { stores } from "./stores.ts";

export const DEFAULT_MAGPIE_BASE_URL = "http://127.0.0.1:3425/v1";
export const PRIMARY_ILLUSTRATE_MODEL = "codex/gpt-image-2" as const;
/** Plans and draws the 图示 when Settings → model services leaves 图示 unset. */
const VISUAL_DEFAULT_MODEL = "group/smart-split";
export const FALLBACK_ILLUSTRATE_MODEL = "ai-studio/gemini-3.1-flash-image" as const;
const IMAGE_GENERATION_TIMEOUT_MS = 90_000;
const SEARCH_TIMEOUT_MS = 15_000;

const SAFE_ILLUSTRATION_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const ALLOWED_IMAGE_MIMES = new Set([
	"image/png",
	"image/jpeg",
	"image/svg+xml",
	"image/webp",
]);

export type VisualAidKind = "diagram" | "image" | "search";

export interface VisualAidRequest {
	action?: "visual-aid";
	kind: VisualAidKind;
	text: string;
	locale: "zh-CN" | "en";
	isUnansweredQuestion?: boolean;
}

export interface VisualAidResponse {
	ok: true;
	kind: VisualAidKind;
	markdown?: string;
	items?: IllustrateItem[];
	queryUsed?: string;
	fallbackUsed?: boolean;
}

export interface StoredIllustrationMeta {
	id: string;
	ext: "png" | "jpg" | "webp" | "svg";
	mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/svg+xml";
	caption: string;
	prompt: string;
	modelUsed: string;
	sourceLabel: string;
	createdAt: string;
}

export interface IllustrateRuntimeOptions {
	fetchImpl?: typeof fetch;
	magpieBaseUrl?: string;
	illustrationsDir?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	readSettings?: () => UserSettings;
	diagramModelRunner?: (args: {
		systemPrompt: string;
		userPrompt: string;
	}) => Promise<string>;
}

interface MagpieImageDataItem {
	b64_json?: string;
	url?: string;
	mime_type?: string;
}

interface MagpieImagesResponse {
	data?: MagpieImageDataItem[];
	model?: string;
	error?: { message?: string } | string;
}

export function resolveMagpieBaseUrl(override?: string): string {
	const raw = (override ?? process.env.LH_MAGPIE_BASE_URL ?? DEFAULT_MAGPIE_BASE_URL).trim();
	return raw.replace(/\/+$/, "");
}

export function formatIllustrationModelBadge(modelId: string): string {
	switch (modelId) {
		case "codex/gpt-image-2":
			return "GPT Image 2";
		case "ai-studio/gemini-3.1-flash-image":
			return "Gemini 3.1 Flash Image";
		case "ai-studio/gemini-nano-banana-2.1":
			return "Gemini Nano Banana 2.1";
		default: {
			const slash = modelId.indexOf("/");
			return slash >= 0 ? modelId.slice(slash + 1) : modelId;
		}
	}
}

function detectMimeAndExt(
	bytes: Buffer,
	hintMime?: string,
): { mimeType: StoredIllustrationMeta["mimeType"]; ext: StoredIllustrationMeta["ext"] } {
	const cleanedHint = hintMime?.split(";")[0]?.trim().toLowerCase();
	if (cleanedHint === "image/png") return { mimeType: "image/png", ext: "png" };
	if (cleanedHint === "image/jpeg" || cleanedHint === "image/jpg") {
		return { mimeType: "image/jpeg", ext: "jpg" };
	}
	if (cleanedHint === "image/webp") return { mimeType: "image/webp", ext: "webp" };
	if (cleanedHint === "image/svg+xml") return { mimeType: "image/svg+xml", ext: "svg" };

	if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
		return { mimeType: "image/png", ext: "png" };
	}
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return { mimeType: "image/jpeg", ext: "jpg" };
	}
	if (
		bytes.length >= 12 &&
		bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
		bytes.subarray(8, 12).toString("ascii") === "WEBP"
	) {
		return { mimeType: "image/webp", ext: "webp" };
	}
	const head = bytes.subarray(0, 256).toString("utf8").trimStart();
	if (head.startsWith("<svg") || head.startsWith("<?xml")) {
		return { mimeType: "image/svg+xml", ext: "svg" };
	}
	return { mimeType: "image/png", ext: "png" };
}

function writeAtomic(targetPath: string, content: Buffer | string): void {
	const dir = path.dirname(targetPath);
	mkdirSync(dir, { recursive: true });
	const tmpPath = `${targetPath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
	writeFileSync(tmpPath, content);
	try {
		renameSync(tmpPath, targetPath);
	} catch {
		writeFileSync(targetPath, content);
		try {
			unlinkSync(tmpPath);
		} catch {
			/* ignore */
		}
	}
}

async function fetchWithTimeout(
	fetchFn: typeof fetch,
	url: string,
	init: RequestInit,
	timeoutMs: number,
	parentSignal?: AbortSignal,
): Promise<Response> {
	const controller = new AbortController();
	const onAbort = () => controller.abort();
	if (parentSignal) {
		if (parentSignal.aborted) controller.abort();
		else parentSignal.addEventListener("abort", onAbort, { once: true });
	}
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		return await fetchFn(url, { ...init, signal: controller.signal });
	} finally {
		clearTimeout(timer);
		parentSignal?.removeEventListener("abort", onAbort);
	}
}

async function callSingleMagpieModel(args: {
	model: string;
	prompt: string;
	magpieBaseUrl: string;
	fetchFn: typeof fetch;
	timeoutMs: number;
	signal?: AbortSignal;
}): Promise<{ bytes: Buffer; mimeHint?: string; modelUsed: string }> {
	const endpoint = `${args.magpieBaseUrl}/images/generations`;
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
	};
	const apiKey = process.env.LH_MAGPIE_API_KEY?.trim();
	if (apiKey) {
		headers.Authorization = `Bearer ${apiKey}`;
	}

	const res = await fetchWithTimeout(
		args.fetchFn,
		endpoint,
		{
			method: "POST",
			headers,
			body: JSON.stringify({
				model: args.model,
				prompt: args.prompt,
				n: 1,
				size: "1024x1024",
			}),
		},
		args.timeoutMs,
		args.signal,
	);

	if (!res.ok) {
		const errBody = await res.text().catch(() => "");
		throw new Error(`Magpie image generation (${args.model}) HTTP ${res.status}: ${errBody.slice(0, 240)}`);
	}

	const payload = (await res.json()) as MagpieImagesResponse;
	const first = Array.isArray(payload?.data) ? payload.data[0] : undefined;
	if (!first) {
		throw new Error(`Magpie image generation (${args.model}) returned empty data array`);
	}

	const resolvedModel = typeof payload.model === "string" && payload.model.trim().length > 0
		? payload.model.trim()
		: args.model;

	const b64Raw = first.b64_json;
	if (typeof b64Raw === "string" && b64Raw.trim().length > 0) {
		const trimmed = b64Raw.trim();
		const dataUriMatch = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(trimmed);
		const mimeHint = first.mime_type ?? dataUriMatch?.[1];
		const pureB64 = dataUriMatch ? dataUriMatch[2]! : trimmed;
		const bytes = Buffer.from(pureB64, "base64");
		if (bytes.byteLength === 0) {
			throw new Error(`Magpie image generation (${args.model}) returned empty image payload`);
		}
		return { bytes, mimeHint, modelUsed: resolvedModel };
	}

	if (typeof first.url === "string" && first.url.trim().length > 0) {
		const imageUrl = first.url.trim();
		const dataUriMatch = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(imageUrl);
		if (dataUriMatch) {
			const bytes = Buffer.from(dataUriMatch[2]!, "base64");
			if (bytes.byteLength === 0) {
				throw new Error(`Magpie image generation (${args.model}) returned empty data URL`);
			}
			return { bytes, mimeHint: first.mime_type ?? dataUriMatch[1], modelUsed: resolvedModel };
		}
		const imgRes = await fetchWithTimeout(args.fetchFn, imageUrl, { method: "GET" }, args.timeoutMs, args.signal);
		if (!imgRes.ok) {
			throw new Error(`Failed to fetch generated image URL (${imgRes.status})`);
		}
		const bytes = Buffer.from(await imgRes.arrayBuffer());
		if (bytes.byteLength === 0) {
			throw new Error(`Fetched empty image bytes from Magpie URL`);
		}
		const mimeHint = first.mime_type ?? imgRes.headers.get("content-type") ?? undefined;
		return { bytes, mimeHint, modelUsed: resolvedModel };
	}

	throw new Error(`Magpie image generation (${args.model}) returned neither encoded data nor url`);
}

export async function generateEducationalImage(
	input: {
		prompt: string;
		caption: string;
		model?: IllustrateInput["model"];
	},
	opts?: IllustrateRuntimeOptions,
): Promise<IllustrateItem> {
	const fetchFn = opts?.fetchImpl ?? globalThis.fetch;
	const magpieBaseUrl = resolveMagpieBaseUrl(opts?.magpieBaseUrl);
	const illustrationsDir = opts?.illustrationsDir ?? PATHS.illustrations;
	const timeoutMs = opts?.timeoutMs ?? IMAGE_GENERATION_TIMEOUT_MS;
	const requestedModel = input.model ?? PRIMARY_ILLUSTRATE_MODEL;

	const candidateModels =
		requestedModel === PRIMARY_ILLUSTRATE_MODEL
			? ([PRIMARY_ILLUSTRATE_MODEL, FALLBACK_ILLUSTRATE_MODEL] as const)
			: ([requestedModel] as const);

	const errors: string[] = [];
	let generated: { bytes: Buffer; mimeHint?: string; modelUsed: string } | null = null;

	for (const candidate of candidateModels) {
		if (opts?.signal?.aborted) {
			throw new Error("Operation aborted");
		}
		try {
			generated = await callSingleMagpieModel({
				model: candidate,
				prompt: input.prompt,
				magpieBaseUrl,
				fetchFn,
				timeoutMs,
				signal: opts?.signal,
			});
			break;
		} catch (err) {
			errors.push(`${candidate}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	if (!generated) {
		throw new Error(`Educational image generation failed (${errors.join(" | ")})`);
	}

	let { bytes } = generated;
	const { mimeType, ext } = detectMimeAndExt(bytes, generated.mimeHint);
	if (mimeType === "image/svg+xml") {
		const sanitized = sanitizeInlineSvg(bytes.toString("utf8"));
		if (!sanitized) {
			throw new Error("Generated SVG failed safety sanitization");
		}
		bytes = Buffer.from(sanitized, "utf8");
	}

	const id = `ill_${Date.now().toString(36)}_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
	const sourceLabel = formatIllustrationModelBadge(generated.modelUsed);
	const meta: StoredIllustrationMeta = {
		id,
		ext,
		mimeType,
		caption: input.caption.trim(),
		prompt: input.prompt.trim(),
		modelUsed: generated.modelUsed,
		sourceLabel,
		createdAt: new Date().toISOString(),
	};

	const binPath = path.join(illustrationsDir, `${id}.${ext}`);
	const metaPath = path.join(illustrationsDir, `${id}.json`);
	writeAtomic(binPath, bytes);
	writeAtomic(metaPath, `${JSON.stringify(meta, null, 2)}\n`);

	return {
		id,
		imageUrl: `/api/illustrate/${id}`,
		caption: meta.caption,
		mode: "generate",
		sourceLabel,
		modelUsed: generated.modelUsed,
	};
}

interface WikimediaPage {
	pageid?: number;
	index?: number;
	title?: string;
	imageinfo?: Array<{
		url?: string;
		thumburl?: string;
		descriptionurl?: string;
		mime?: string;
		extmetadata?: {
			ObjectName?: { value?: string };
			ImageDescription?: { value?: string };
		};
	}>;
}

function stripHtmlTags(raw: string): string {
	return raw
		.replace(/<[^>]*>/g, " ")
		.replace(/&quot;/g, '"')
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&#39;/g, "'")
		.replace(/\s+/g, " ")
		.trim();
}

function cleanWikimediaTitle(page: WikimediaPage): string {
	const metaName = page.imageinfo?.[0]?.extmetadata?.ObjectName?.value;
	if (typeof metaName === "string") {
		const stripped = stripHtmlTags(metaName);
		if (stripped.length >= 3 && !/^file:/i.test(stripped)) {
			return stripped.replace(/\.[^.]{2,5}$/, "").trim();
		}
	}
	const rawTitle = page.title ?? "Scientific Figure";
	return rawTitle
		.replace(/^File:/i, "")
		.replace(/\.[^.]{2,5}$/, "")
		.replace(/_/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

export async function searchEducationalFigures(
	input: {
		query: string;
		caption?: string;
	},
	opts?: IllustrateRuntimeOptions,
): Promise<IllustrateItem[]> {
	const fetchFn = opts?.fetchImpl ?? globalThis.fetch;
	const query = input.query.trim();
	if (!query) return [];

	const url =
		`https://commons.wikimedia.org/w/api.php?action=query&generator=search` +
		`&gsrsearch=${encodeURIComponent(query)}` +
		`&gsrnamespace=6&gsrlimit=4&prop=imageinfo&iiprop=url|extmetadata|mime&iiurlwidth=960&format=json`;

	const res = await fetchWithTimeout(
		fetchFn,
		url,
		{
			method: "GET",
			headers: {
				"User-Agent": "LearnHarness/1.0 (Educational Local App)",
				Accept: "application/json",
			},
		},
		opts?.timeoutMs ?? SEARCH_TIMEOUT_MS,
		opts?.signal,
	);

	if (!res.ok) {
		throw new Error(`Wikimedia Commons search failed with HTTP ${res.status}`);
	}

	const payload = (await res.json()) as {
		query?: {
			pages?: Record<string, WikimediaPage> | WikimediaPage[];
		};
	};

	const rawPages = payload?.query?.pages;
	if (!rawPages) return [];

	const pages = (Array.isArray(rawPages) ? rawPages : Object.values(rawPages)).sort(
		(a, b) => (a.index ?? 999) - (b.index ?? 999),
	);

	const items: IllustrateItem[] = [];
	const baseCaption = input.caption?.trim() ?? "";

	for (const page of pages) {
		const info = page.imageinfo?.[0];
		if (!info) continue;
		const mime = info.mime?.trim().toLowerCase() ?? "";
		if (!ALLOWED_IMAGE_MIMES.has(mime)) continue;
		const imageUrl = (info.thumburl || info.url || "").trim();
		if (!imageUrl) continue;

		const title = cleanWikimediaTitle(page);
		const attributionUrl =
			info.descriptionurl?.trim() ||
			(page.title ? `https://commons.wikimedia.org/wiki/${encodeURIComponent(page.title)}` : undefined);
		const hash = createHash("sha256").update(imageUrl).digest("hex").slice(0, 10);
		const id = page.pageid ? `wiki_${page.pageid}` : `wiki_${hash}`;

		const caption =
			baseCaption && title && !baseCaption.toLowerCase().includes(title.toLowerCase())
				? `${baseCaption} — ${title}`
				: baseCaption || title;

		items.push({
			id,
			imageUrl,
			caption,
			mode: "search",
			sourceLabel: "Wikimedia Commons",
			...(attributionUrl ? { attributionUrl } : {}),
		});
	}

	return items;
}

export async function runIllustrate(
	input: IllustrateInput,
	opts?: IllustrateRuntimeOptions,
): Promise<IllustrateItem[]> {
	if (input.mode === "generate") {
		const item = await generateEducationalImage(
			{
				prompt: input.promptOrQuery,
				caption: input.caption,
				model: input.model,
			},
			opts,
		);
		return [item];
	}
	return searchEducationalFigures(
		{
			query: input.promptOrQuery,
			caption: input.caption,
		},
		opts,
	);
}

// ─── Bilingual STEM Keyword & Deterministic Visual Aid Helpers ───────────────

const ZH_EN_STEM_LEXICON: ReadonlyArray< readonly [RegExp, string] > = [
	[/双酚\s*A|DGEBA/i, "bisphenol A diglycidyl ether"],
	[/环氧氯丙烷/i, "epichlorohydrin"],
	[/环氧树脂|环氧基|环氧乙烷|oxirane|epoxide/i, "epoxide ring opening"],
	[/伯胺|primary\s*amine/i, "primary amine"],
	[/丙烯酸酯|甲基丙烯酸甲酯|acrylate|MMA/i, "acrylate monomer"],
	[/自由基聚合|radical\s*polymer/i, "free radical polymerization"],
	[/交联|凝胶点|crosslink|gel\s*point/i, "polymer crosslinking network"],
	[/苯乙烯|styrene/i, "styrene"],
	[/苯环|芳香|benzene/i, "benzene ring"],
	[/乙醇|ethanol/i, "ethanol"],
	[/乙酸|醋酸|acetic\s*acid/i, "acetic acid"],
	[/氨|ammonia/i, "ammonia"],
	[/氢键|hydrogen\s*bond/i, "hydrogen bonding"],
	[/亲核取代|SN1|SN2/i, "nucleophilic substitution"],
	[/活化能|阿伦尼乌斯|Arrhenius|activation\s*energy/i, "activation energy diagram"],
	[/化学平衡|勒夏特列|Le\s*Chatelier/i, "chemical equilibrium"],
	[/电化学|原电池|电解池|galvanic|electrochem/i, "galvanic cell diagram"],
	[/简谐|阻尼振动|harmonic\s*oscillator/i, "damped harmonic oscillator"],
	[/胡克定律|弹簧|应力|应变|stress[-\s]*strain|Hooke/i, "stress strain curve"],
	[/折射|斯涅尔|Snell|refraction/i, "refraction Snell law"],
	[/衍射|干涉|双缝|diffraction|interference/i, "double slit interference"],
	[/电场|高斯定律|电容器|capacitor|electric\s*field/i, "electric field lines"],
	[/磁场|洛伦兹|电磁感应|法拉第|magnetic\s*field|Faraday/i, "magnetic field induction"],
	[/热力学|卡诺|熵|Carnot|entropy|thermodynamic/i, "Carnot cycle thermodynamics"],
	[/贝叶斯|先验|后验|Bayes/i, "Bayes theorem probability"],
	[/正态分布|高斯分布|normal\s*distribution|Gaussian/i, "normal distribution"],
	[/特征值|特征向量|线性变换|eigenvalue|eigenvector/i, "eigenvector linear transformation"],
	[/傅里叶|频谱|Fourier/i, "Fourier transform"],
	[/导数|切线|链式法则|积分|derivative|chain\s*rule|integral/i, "derivative tangent line"],
	[/有丝分裂|减数分裂|mitosis|meiosis/i, "mitosis stages"],
	[/光合作用|叶绿体|photosynthesis/i, "photosynthesis diagram"],
	[/DNA|转录|翻译|核糖体|transcription|ribosome/i, "DNA transcription translation"],
];

const DETERMINISTIC_CHEM_PATTERNS: ReadonlyArray<{
	pattern: RegExp;
	line: string;
}> = [
	{
		pattern: /双酚\s*A|DGEBA/i,
		line: "CC(C)(c1ccc(OCC2CO2)cc1)c3ccc(OCC4CO4)cc3 (DGEBA)",
	},
	{
		pattern: /环氧|oxirane|epoxide/i,
		line: "CC1CO1 (Epoxide / 环氧基)",
	},
	{
		pattern: /伯胺|primary\s*amine|R-?NH2/i,
		line: "CCN (Primary amine / 伯胺)",
	},
	{
		pattern: /丙烯酸|acrylate|MMA/i,
		line: "C=CC(=O)OC (Acrylate / 丙烯酸酯)",
	},
	{
		pattern: /苯乙烯|styrene/i,
		line: "C=Cc1ccccc1 (Styrene / 苯乙烯)",
	},
	{
		pattern: /苯环|benzene/i,
		line: "c1ccccc1 (Benzene / 苯环)",
	},
	{
		pattern: /乙醇|ethanol/i,
		line: "CCO (Ethanol / 乙醇)",
	},
	{
		pattern: /乙酸|醋酸|acetic\s*acid/i,
		line: "CC(=O)O (Acetic acid / 乙酸)",
	},
];

const ENGLISH_STOPWORDS = new Set([
	"the", "and", "for", "with", "that", "this", "from", "what", "which", "when", "where",
	"how", "why", "does", "are", "was", "were", "will", "would", "can", "could", "should",
	"into", "about", "below", "above", "following", "given", "find", "show", "prove",
	"explain", "choose", "select", "correct", "answer", "option", "options", "problem",
	"question", "consider", "suppose", "true", "false",
]);

export function extractScientificSearchKeywords(text: string): string {
	const cleaned = text
		.replace(/\$\$?[\s\S]*?\$\$?/g, " ")
		.replace(/[`*_#>~]/g, " ")
		.replace(/\s+/g, " ")
		.trim();

	const matchedTerms: string[] = [];
	for (const [pattern, englishTerm] of ZH_EN_STEM_LEXICON) {
		if (pattern.test(cleaned) && !matchedTerms.includes(englishTerm)) {
			matchedTerms.push(englishTerm);
			if (matchedTerms.length >= 2) break;
		}
	}

	const englishTokens = (cleaned.match(/[A-Za-z][A-Za-z0-9-]{2,}/g) ?? [])
		.filter((word) => !ENGLISH_STOPWORDS.has(word.toLowerCase()))
		.slice(0, 5);

	if (matchedTerms.length > 0) {
		const extra = englishTokens
			.filter((tok) => !matchedTerms.join(" ").toLowerCase().includes(tok.toLowerCase()))
			.slice(0, 2);
		return [...matchedTerms, ...extra].join(" ").trim();
	}

	if (englishTokens.length > 0) {
		return englishTokens.join(" ");
	}

	return cleaned.slice(0, 60) || "scientific diagram";
}

function escapeXml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function truncateLabel(text: string, maxChars: number): string {
	const single = text.replace(/\s+/g, " ").trim();
	return single.length <= maxChars ? single : `${single.slice(0, maxChars - 1)}…`;
}

export function buildDeterministicDiagramMarkdown(
	text: string,
	locale: "zh-CN" | "en",
	isUnansweredQuestion: boolean,
): string {
	const plain = text
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/\$\$?([^$]+)\$\$?/g, (_, tex: string) => tex
			.replace(/\\(?:text|mathrm|mathit|mathbf|operatorname)\{([^}]*)\}/g, "$1")
			.replace(/\\[,;:! ]/g, " ")
			.replace(/\\(?:times|cdot)/g, "×")
			.replace(/\\([A-Za-z]+)/g, "$1")
			.replace(/[{}]/g, ""))
		.replace(/\s+/g, " ")
		.trim();

	// Strip trailing options block when extracting problem setup summary
	const stemOnly = plain.split(/\bOptions:\s*A\./i)[0]?.trim() || plain;
	const clauses = stemOnly
		.split(/[。！？；.!?;，,]/)
		.map((s) => s.trim())
		.filter((s) => s.length >= 2);

	const box1Title = locale === "zh-CN" ? "已知条件 / 设定" : "Given Setup";
	const box2Title = locale === "zh-CN" ? "关键结构与物理量" : "Structure & Quantities";
	const box3Title = isUnansweredQuestion
		? locale === "zh-CN"
			? "待判断目标 (?)"
			: "Target to Determine (?)"
		: locale === "zh-CN"
			? "核心机制关系"
			: "Key Mechanism";

	const line1 = escapeXml(truncateLabel(clauses[0] ?? stemOnly, 24));
	const line2 = escapeXml(truncateLabel(clauses[1] ?? (locale === "zh-CN" ? "观察题干给定的结构与参数" : "Inspect given structures & parameters"), 24));
	const line3 = escapeXml(
		isUnansweredQuestion
			? locale === "zh-CN"
				? "仅展示设定，不提示答案"
				: "Setup only — answer unrevealed"
			: truncateLabel(clauses[2] ?? (locale === "zh-CN" ? "结合因果链推导" : "Trace causal relation"), 24),
	);

	const chemMatches = DETERMINISTIC_CHEM_PATTERNS.filter((entry) => entry.pattern.test(plain)).slice(0, 3);
	const chemSection =
		chemMatches.length > 0
			? [
					"```chem",
					`title: ${locale === "zh-CN" ? "题干涉及的化学结构" : "Referenced Chemical Structures"}`,
					...chemMatches.map((m) => m.line),
					"```",
					"",
				].join("\n")
			: "";

	const svgBlock = [
		"```svg",
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 260">`,
		`  <defs>`,
		`    <marker id="va-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">`,
		`      <path d="M 0 1 L 9 5 L 0 9 z" fill="#53614f" />`,
		`    </marker>`,
		`  </defs>`,
		`  <rect x="8" y="8" width="624" height="244" rx="8" fill="#f6f7f1" stroke="#d9ddd0" stroke-width="1" />`,
		`  <rect x="28" y="56" width="172" height="144" rx="6" fill="#ffffff" stroke="#899582" stroke-width="1.25" />`,
		`  <text x="114" y="86" text-anchor="middle" font-family="Barlow, Noto Sans SC, sans-serif" font-size="13" font-weight="600" fill="#1f2a1f">${escapeXml(box1Title)}</text>`,
		`  <line x1="44" y1="98" x2="184" y2="98" stroke="#d9ddd0" stroke-width="1" />`,
		`  <text x="114" y="134" text-anchor="middle" font-family="Barlow, Noto Sans SC, sans-serif" font-size="12" fill="#53614f">${line1}</text>`,
		`  <line x1="200" y1="128" x2="232" y2="128" stroke="#53614f" stroke-width="1.5" marker-end="url(#va-arrow)" />`,
		`  <rect x="236" y="56" width="172" height="144" rx="6" fill="#ffffff" stroke="#2a7ab0" stroke-width="1.25" />`,
		`  <text x="322" y="86" text-anchor="middle" font-family="Barlow, Noto Sans SC, sans-serif" font-size="13" font-weight="600" fill="#1f2a1f">${escapeXml(box2Title)}</text>`,
		`  <line x1="252" y1="98" x2="392" y2="98" stroke="#d9ddd0" stroke-width="1" />`,
		`  <text x="322" y="134" text-anchor="middle" font-family="Barlow, Noto Sans SC, sans-serif" font-size="12" fill="#53614f">${line2}</text>`,
		`  <line x1="408" y1="128" x2="440" y2="128" stroke="#53614f" stroke-width="1.5" marker-end="url(#va-arrow)" />`,
		`  <rect x="444" y="56" width="168" height="144" rx="6" fill="#f8eaf7" stroke="#942392" stroke-width="1.25" stroke-dasharray="${isUnansweredQuestion ? "5 3" : "none"}" />`,
		`  <text x="528" y="86" text-anchor="middle" font-family="Barlow, Noto Sans SC, sans-serif" font-size="13" font-weight="600" fill="#8b2089">${escapeXml(box3Title)}</text>`,
		`  <line x1="460" y1="98" x2="596" y2="98" stroke="#d9ddd0" stroke-width="1" />`,
		`  <text x="528" y="134" text-anchor="middle" font-family="Barlow, Noto Sans SC, sans-serif" font-size="12" fill="#53614f">${line3}</text>`,
		`</svg>`,
		"```",
	].join("\n");

	const legend =
		locale === "zh-CN"
			? isUnansweredQuestion
				? "图例：实线框表示题干已给出的条件与结构，虚线框表示待你判断的目标关系（不含答案提示）。"
				: "图例：从左至右依次展示问题条件、关键结构/物理量与作用关系。"
			: isUnansweredQuestion
				? "Legend: Solid boxes show the given setup and structures; the dashed target frame marks what you need to determine without hinting the answer."
				: "Legend: Left-to-right schematic mapping the given setup, key structures/quantities, and mechanism.";

	return `${chemSection}${svgBlock}\n\n${legend}`;
}

function sanitizeSvgFencesInMarkdown(markdown: string): string {
	return markdown.replace(/```svg\s*\r?\n([\s\S]*?)```/gi, (_match, rawSvg: string) => {
		const clean = sanitizeInlineSvg(rawSvg);
		if (!clean) return "";
		return `\`\`\`svg\n${clean}\n\`\`\``;
	});
}

export function buildVisualAidImagePrompt(
	text: string,
	locale: "zh-CN" | "en",
	isUnansweredQuestion: boolean,
): string {
	const stem = text.replace(/\s+/g, " ").trim().slice(0, 900);
	const labelLang = locale === "zh-CN" ? "concise Simplified Chinese or standard scientific symbols" : "concise English or standard scientific symbols";
	const spoilerGuard = isUnansweredQuestion
		? "CRITICAL PEDAGOGICAL RULE: Illustrate ONLY the problem setup, molecular structures, apparatus, and given physical/geometric quantities — NEVER reveal, compute, highlight, or hint which answer choice or final result is correct."
		: "Illustrate the core scientific mechanism, spatial relationships, and labeled components clearly.";
	return [
		"Clean educational scientific schematic diagram on a flat pure white background, crisp vector-like technical illustration, high legibility, minimal text clutter.",
		`Use ${labelLang} for short labels only.`,
		spoilerGuard,
		`Problem / topic context: ${stem}`,
	].join(" ");
}

/** One plain-text answer from the configured light model (the cheap slot,
 *  else strong; never the Claude CLI). Tests inject diagramModelRunner. */
async function lightModelText(
	systemPrompt: string,
	userPrompt: string,
	timeoutMs: number,
	opts?: IllustrateRuntimeOptions,
): Promise<string> {
	if (opts?.diagramModelRunner) return (await opts.diagramModelRunner({ systemPrompt, userPrompt })).trim();
	const settings = opts?.readSettings ? opts.readSettings() : stores.settingsStore.readSettings();
	const strong = resolveSlot(settings?.models?.strong);
	const cheap = resolveSlot(settings?.models?.cheap);
	const chosen = readModelServices(settings).defaults.visual;
	// The owner's 图示 choice in Settings → model services; unset, the Magpie smart route.
	const smart = piModels().getModel("custom", VISUAL_DEFAULT_MODEL) ? { provider: "custom", id: VISUAL_DEFAULT_MODEL, thinkingLevel: "medium" as const } : null;
	const spec =
		(chosen && chosen.provider !== CLAUDE_CODE_PROVIDER ? chosen : null) ??
		smart ??
		(cheap && cheap.provider !== CLAUDE_CODE_PROVIDER ? cheap : null) ??
		(strong && strong.provider !== CLAUDE_CODE_PROVIDER ? strong : null);
	if (!spec) throw new Error("No API model is set for visual aids (Settings → model services → 图示).");
	const engine = piEngineForSpec(spec, false);
	const agent = new Agent({
		identity: APP_IDENTITY,
		initialState: { systemPrompt, model: engine.model, thinkingLevel: engine.level, tools: [], messages: [] },
		streamFn: engine.streamFn,
		finishTurn: () => ({ action: "end" }),
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			agent.prompt({ role: "user", timestamp: Date.now(), content: userPrompt }),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					agent.abort();
					reject(new Error("The model took too long."));
				}, timeoutMs);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
	const last = agent.state.messages.findLast((m) => m.role === "assistant");
	return last && Array.isArray(last.content)
		? last.content
				.filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
				.map((b) => b.text)
				.join("\n")
				.trim()
		: "";
}

function spoilerRule(isUnansweredQuestion: boolean): string {
	return isUnansweredQuestion
		? "The learner has NOT answered yet. Show the setup and the mechanism they need to reason with, but never the computed result, the final number, or which option is correct."
		: "The learner has answered. You may show the mechanism that explains the result.";
}

interface VisualPlan {
	idea: string;
	imagePrompt: string;
	searchQueries: string[];
}

const visualPlans = new Map<string, Promise<VisualPlan>>();

/** What picture would actually help, decided once per question and shared
 *  by the AI figure and the figure search. */
function planVisual(
	text: string,
	locale: "zh-CN" | "en",
	isUnansweredQuestion: boolean,
	opts?: IllustrateRuntimeOptions,
): Promise<VisualPlan> {
	const key = JSON.stringify([locale, isUnansweredQuestion, text]);
	const existing = visualPlans.get(key);
	if (existing) return existing;
	const lang = locale === "zh-CN" ? "Simplified Chinese" : "English";
	const systemPrompt = [
		"You are an expert teacher-illustrator planning visual aids for one question a learner is studying. The subject can be anything: chemistry, physics, biology, engineering, mathematics, statistics, computing, economics, history, geography, art or a foreign language.",
		"First decide which single picture would genuinely help a learner understand the idea behind the question: for example the microscopic or physical mechanism, a geometric construction or a graph, a process or data view, the real object, organism, place or apparatus, or a scene that pins down the meaning of a word or sentence. Never a flowchart or boxes that restate the question text.",
		spoilerRule(isUnansweredQuestion),
		"Return JSON only, no code fence:",
		`{"idea": "<one short sentence in ${lang}: what the picture shows and what to notice>",`,
		` "imagePrompt": "<English prompt for an image model, 60-120 words>",`,
		` "searchQueries": ["<2-4 English words>", "<an alternative>"]}`,
		"imagePrompt: describe ONE concrete, factually accurate scene: the subject, the viewpoint (for example a close-up cutaway, a cross-section, or two side-by-side panels 'before' and 'after'), correct relative sizes and proportions. "
			+ "Style: clean modern textbook illustration, soft flat shading, pure white background, generous whitespace, calm palette with one accent colour (deep magenta #942392) and one secondary blue, crisp edges, detail only where it matters. "
			+ `At most three short labels in ${lang}. No sentences, no equations, no numbers unless the question gives them, no watermark, no logos, no UI, no decorative clutter, no people unless the question is about them.`,
		"searchQueries: the concrete things a real figure on Wikimedia Commons would show (a named object, organism, molecule, material, place, artwork, apparatus or phenomenon), in English, most specific first, never question words or numbers. Use [] when real reference figures would not help (for example pure algebra or grammar).",
	].join("\n");
	const plan = lightModelText(systemPrompt, text.slice(0, 4_000), 120_000, opts)
		.then((raw) => {
			const parsed = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, "")) as Partial<VisualPlan>;
			if (typeof parsed.imagePrompt !== "string" || parsed.imagePrompt.trim().length < 30 || typeof parsed.idea !== "string") {
				throw new Error("The model did not return a usable picture plan.");
			}
			const searchQueries = Array.isArray(parsed.searchQueries)
				? parsed.searchQueries.filter((q): q is string => typeof q === "string" && q.trim().length > 2).slice(0, 3)
				: [];
			return { idea: parsed.idea.trim(), imagePrompt: parsed.imagePrompt.trim(), searchQueries };
		})
		.catch((err: unknown) => {
			visualPlans.delete(key);
			throw err;
		});
	visualPlans.set(key, plan);
	return plan;
}

async function generateDiagramMarkdownWithLlm(
	text: string,
	locale: "zh-CN" | "en",
	isUnansweredQuestion: boolean,
	opts?: IllustrateRuntimeOptions,
): Promise<string> {
	const lang = locale === "zh-CN" ? "Simplified Chinese" : "English";
	const systemPrompt = [
		"You draw ONE explanatory figure as SVG for a learner, at the quality of a figure in a well-designed modern textbook. The subject can be any field, from science and mathematics to history or a language.",
		"Content:",
		"- Show the idea behind the question: a mechanism, forces, a geometric construction, a graph with labelled axes, a structure, a process in 2-3 stages, a timeline or map, or a before/after comparison. Do NOT restate the question as text boxes and do NOT draw a generic flowchart.",
		`- ${spoilerRule(isUnansweredQuestion)}`,
		"- The content must be correct. When the question gives sizes or quantities, draw them to scale.",
		"Design:",
		'- One <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 380">, no width/height attributes, no <script>, no <foreignObject>, no external references. It is often shown on a phone about 320px wide, so everything must stay legible at half size.',
		'- First child: <rect width="600" height="380" rx="12" fill="#ffffff"/>.',
		"- Palette: ink #1f2a1f, muted text #53614f, light rules #d9ddd0, accent #942392 with tint #f8eaf7, secondary #2a7ab0 with tint #e3eff7, and if needed #8dbf5a or #b5651d. Colour encodes meaning, not decoration.",
		"- font-family=\"system-ui, -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif\". Labels 20px (panel titles 22px bold), nothing smaller than 17px.",
		"- Every text stays inside the canvas with at least 16px margin and never overlaps a shape, a line, an arrow or another text. A Chinese character is about one font-size wide: size boxes and gaps for their text.",
		"- At most about 6 short labels (up to 8 Chinese characters or 3 English words each); put explanations in the caption, not in the figure. Generous whitespace. Simple geometric shapes, 2px strokes, rounded corners, arrowheads via <marker>.",
		"- One idea per figure, reading left to right. For a comparison use two panels with short titles.",
		`Output Markdown only: one \`\`\`svg fenced block, then one caption line in ${lang} (at most 40 characters) saying what to notice. Nothing else.`,
	].join("\n");
	const raw = await lightModelText(systemPrompt, text.slice(0, 6_000), 180_000, opts);
	const markdown = sanitizeSvgFencesInMarkdown(raw);
	if (!markdown.includes("```svg")) throw new Error("The model did not return a drawable figure.");
	return markdown;
}

const visualAidJobs = new Map<string, Promise<VisualAidResponse>>();

/** One job per (kind, locale, spoiler mode, text): the background prefetch
 *  and a later click share it, and a finished result is kept beside the
 *  generated images so a reopened question shows it at once. A template
 *  fallback or an empty search is returned but not kept, so it retries. */
export function cachedVisualAid(req: VisualAidRequest, opts?: IllustrateRuntimeOptions): Promise<VisualAidResponse> {
	const key = createHash("sha256")
		.update(JSON.stringify([req.kind, req.locale, Boolean(req.isUnansweredQuestion), req.text]))
		.digest("hex")
		.slice(0, 32);
	const dir = path.join(opts?.illustrationsDir ?? PATHS.illustrations, "aids");
	const file = path.join(dir, `${key}.json`);
	if (existsSync(file)) return Promise.resolve(JSON.parse(readFileSync(file, "utf8")) as VisualAidResponse);
	let job = visualAidJobs.get(key);
	if (!job) {
		job = generateVisualAid(req, opts)
			.then((result) => {
				if (result.markdown || result.items?.length) {
					mkdirSync(dir, { recursive: true });
					writeFileSync(file, JSON.stringify(result));
				}
				return result;
			})
			.finally(() => visualAidJobs.delete(key));
		visualAidJobs.set(key, job);
	}
	return job;
}

export async function generateVisualAid(
	req: VisualAidRequest,
	opts?: IllustrateRuntimeOptions,
): Promise<VisualAidResponse> {
	const text = req.text.trim();
	if (!text) {
		throw new Error("Visual aid text must not be empty");
	}
	const isUnanswered = Boolean(req.isUnansweredQuestion);

	if (req.kind === "diagram") {
		return { ok: true, kind: "diagram", markdown: await generateDiagramMarkdownWithLlm(text, req.locale, isUnanswered, opts) };
	}

	const plan = await planVisual(text, req.locale, isUnanswered, opts);
	if (req.kind === "image") {
		const item = await generateEducationalImage({ prompt: plan.imagePrompt, caption: plan.idea, model: PRIMARY_ILLUSTRATE_MODEL }, opts);
		return { ok: true, kind: "image", items: [item] };
	}

	const caption = req.locale === "zh-CN" ? "科学参考配图" : "Scientific reference figure";
	for (const query of plan.searchQueries) {
		const items = await searchEducationalFigures({ query, caption }, opts);
		if (items.length) return { ok: true, kind: "search", items, queryUsed: query };
	}
	return { ok: true, kind: "search", items: [], queryUsed: plan.searchQueries[0] ?? "" };
}

export function illustrationAssetResponse(
	id: string,
	opts?: Pick<IllustrateRuntimeOptions, "illustrationsDir">,
): Response {
	if (!SAFE_ILLUSTRATION_ID_RE.test(id)) {
		return Response.json({ error: "Illustration not found" }, { status: 404 });
	}
	const dir = opts?.illustrationsDir ?? PATHS.illustrations;
	const metaPath = path.join(dir, `${id}.json`);
	if (!existsSync(metaPath)) {
		return Response.json({ error: "Illustration not found" }, { status: 404 });
	}

	let meta: StoredIllustrationMeta;
	try {
		meta = JSON.parse(readFileSync(metaPath, "utf8")) as StoredIllustrationMeta;
	} catch {
		return Response.json({ error: "Corrupt illustration metadata" }, { status: 500 });
	}

	if (
		!ALLOWED_IMAGE_MIMES.has(meta.mimeType) ||
		!["png", "jpg", "webp", "svg"].includes(meta.ext)
	) {
		return Response.json({ error: "Unsupported illustration format" }, { status: 404 });
	}

	const binPath = path.join(dir, `${id}.${meta.ext}`);
	if (!existsSync(binPath)) {
		return Response.json({ error: "Illustration binary missing" }, { status: 404 });
	}

	const bytes = readFileSync(binPath);
	return new Response(new Uint8Array(bytes), {
		status: 200,
		headers: {
			"Content-Type": meta.mimeType,
			"Content-Length": String(bytes.byteLength),
			"Cache-Control": "private, max-age=86400, immutable",
			"X-Content-Type-Options": "nosniff",
			...(meta.mimeType === "image/svg+xml"
				? { "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'" }
				: {}),
		},
	});
}

export async function illustrateResponse(
	req: Request,
	opts?: IllustrateRuntimeOptions,
): Promise<Response> {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
	}

	if (!body || typeof body !== "object") {
		return Response.json({ ok: false, error: "JSON object required" }, { status: 400 });
	}

	const payload = body as Record<string, unknown>;

	if (payload.action === "visual-aid") {
		const kind = payload.kind;
		const text = typeof payload.text === "string" ? payload.text : "";
		const locale = payload.locale === "zh-CN" || payload.locale === "en" ? payload.locale : "en";
		const isUnansweredQuestion = Boolean(payload.isUnansweredQuestion);

		if (kind !== "diagram" && kind !== "image" && kind !== "search") {
			return Response.json(
				{ ok: false, error: "kind must be 'diagram', 'image', or 'search'" },
				{ status: 400 },
			);
		}
		if (!text.trim()) {
			return Response.json({ ok: false, error: "text is required" }, { status: 400 });
		}

		try {
			const result = await cachedVisualAid(
				{
					action: "visual-aid",
					kind,
					text,
					locale,
					isUnansweredQuestion,
				},
				opts,
			);
			return Response.json(result);
		} catch (err) {
			return Response.json(
				{ ok: false, error: err instanceof Error ? err.message : "Visual aid generation failed" },
				{ status: 502 },
			);
		}
	}

	const mode = payload.mode;
	const promptOrQuery = typeof payload.promptOrQuery === "string" ? payload.promptOrQuery.trim() : "";
	const caption = typeof payload.caption === "string" ? payload.caption.trim() : "";
	const model =
		payload.model === "codex/gpt-image-2" ||
		payload.model === "ai-studio/gemini-3.1-flash-image" ||
		payload.model === "ai-studio/gemini-nano-banana-2.1"
			? payload.model
			: undefined;

	if ((mode !== "generate" && mode !== "search") || promptOrQuery.length < 3 || caption.length < 2) {
		return Response.json(
			{ ok: false, error: "Requires mode ('generate' | 'search'), promptOrQuery (>=3 chars), and caption (>=2 chars)" },
			{ status: 400 },
		);
	}

	try {
		const items = await runIllustrate(
			{
				mode,
				promptOrQuery,
				caption,
				...(model ? { model } : {}),
			},
			opts,
		);
		return Response.json({ ok: true, kind: "illustrate", items });
	} catch (err) {
		return Response.json(
			{ ok: false, error: err instanceof Error ? err.message : "Illustration request failed" },
			{ status: 502 },
		);
	}
}
