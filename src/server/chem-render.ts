import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import { resolveCommonChemSmiles } from "../core/visual-blocks.ts";

const PUBCHEM_SMILES_PNG_URL =
	"https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/smiles/PNG?image_size=large";
const PUBCHEM_NAME_PNG_BASE =
	"https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/name";
const DEFAULT_PUBCHEM_TIMEOUT_MS = 6_000;
const CACHE_CONTROL_IMMUTABLE_DAY = "public, max-age=86400";
const CACHE_CONTROL_TRANSIENT = "public, max-age=300";

export interface ChemRenderOptions {
	cacheDir?: string;
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
}

export interface ChemRenderResult {
	body: Uint8Array | string;
	contentType: "image/png" | "image/svg+xml; charset=utf-8";
	cacheHit: boolean;
	cacheable: boolean;
	source: "cache-png" | "cache-svg" | "pubchem-smiles" | "pubchem-name";
}

class ChemRenderError extends Error {
	constructor(message: string, readonly status: number) {
		super(message);
	}
}

/** Deterministic SHA-256 hex digest used for `<hash>.png` / `<hash>.svg` filenames. */
export function chemCacheKey(smiles: string, label?: string): string {
	const normalized = smiles.trim();
	const payload = label?.trim() ? `${normalized}\0${label.trim()}` : normalized;
	return createHash("sha256").update(payload).digest("hex");
}

function isValidPngBytes(bytes: Uint8Array): boolean {
	return (
		bytes.byteLength > 16 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	);
}

/** Crash-safe atomic binary file write for raw PNG buffers. */
function writeBytesAtomicSync(file: string, bytes: Uint8Array): void {
	const tmp = `${file}.tmp-${randomUUID()}`;
	try {
		const fd = fs.openSync(tmp, "wx", 0o666);
		try {
			fs.writeFileSync(fd, bytes);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		try {
			fs.renameSync(tmp, file);
			return;
		} catch {
			fs.writeFileSync(file, bytes);
			try {
				fs.unlinkSync(tmp);
			} catch {
				/* ignore leftover temp cleanup error */
			}
		}
	} catch (err) {
		try {
			fs.unlinkSync(tmp);
		} catch {
			/* ignore */
		}
		throw err;
	}
}

/** Heuristic: true when token looks like an IUPAC / common compound name rather than SMILES or Markush R-group. */
export function looksLikeCompoundName(token: string): boolean {
	const s = token.trim();
	if (s.length < 3 || s.length > 80) return false;
	// Generic Markush / R-group placeholders (`R-NH2`, `R-OH`, `Ar-OH`) are not PubChem compound names
	if (/^(?:R\d*'*|Ar|X)-/i.test(s)) return false;
	// Explicit SMILES bond/stereo/branch syntax
	if (/[=#@\\/[\]]/.test(s)) return false;
	// Aromatic SMILES ring notation like `c1ccccc1`
	if (/[cnosp]\d/.test(s)) return false;
	// Must contain letters (at least 2 consecutive letters) and only name-safe characters
	return /^[A-Za-z0-9\s,()-]+$/.test(s) && /[A-Za-z]{2,}/.test(s);
}

async function fetchPubChemPng(
	url: string,
	init: RequestInit,
	fetchImpl: typeof fetch,
	timeoutMs: number,
): Promise<Uint8Array> {
	const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
	if (!res.ok) {
		const message = await res.text();
		throw new ChemRenderError(message || `PubChem HTTP ${res.status} ${res.statusText}`.trim(), res.status);
	}
	const bytes = new Uint8Array(await res.arrayBuffer());
	if (!isValidPngBytes(bytes)) throw new ChemRenderError("PubChem returned an invalid PNG", 502);
	return bytes;
}

/** Renders a chemical species to a PubChem PNG and reads legacy SVG cache entries. */
export async function renderChemImage(
	rawInput: string,
	options?: ChemRenderOptions & { label?: string },
): Promise<ChemRenderResult> {
	const cacheDir = options?.cacheDir ?? PATHS.chemCache;
	const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
	const timeoutMs = options?.timeoutMs ?? DEFAULT_PUBCHEM_TIMEOUT_MS;
	const label = options?.label?.trim();

	const smiles = resolveCommonChemSmiles(rawInput).smiles.trim();
	const pngKey = chemCacheKey(smiles);
	const svgKey = chemCacheKey(smiles, label);
	const pngPath = path.join(cacheDir, `${pngKey}.png`);
	const svgPath = path.join(cacheDir, `${svgKey}.svg`);
	const bareSvgPath = path.join(cacheDir, `${pngKey}.svg`);

	try {
		if (fs.existsSync(pngPath)) {
			const cachedPng = fs.readFileSync(pngPath);
			if (isValidPngBytes(cachedPng)) {
				return {
					body: new Uint8Array(cachedPng),
					contentType: "image/png",
					cacheHit: true,
					cacheable: true,
					source: "cache-png",
				};
			}
		}
		for (const candidateSvg of [svgPath, bareSvgPath]) {
			if (fs.existsSync(candidateSvg)) {
				const cachedSvg = fs.readFileSync(candidateSvg, "utf-8");
				if (cachedSvg.includes("<svg")) {
					return {
						body: cachedSvg,
						contentType: "image/svg+xml; charset=utf-8",
						cacheHit: true,
						cacheable: true,
						source: "cache-svg",
					};
				}
			}
		}
	} catch {
		/* Cache reads are optional. Continue to live PubChem rendering. */
	}

	let png: Uint8Array;
	let source: "pubchem-smiles" | "pubchem-name" = "pubchem-smiles";
	try {
		png = await fetchPubChemPng(PUBCHEM_SMILES_PNG_URL, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "image/png" },
			body: `smiles=${encodeURIComponent(smiles)}`,
		}, fetchImpl, timeoutMs);
	} catch (error) {
		if (!(error instanceof ChemRenderError) || error.status < 400 || error.status >= 500 || !looksLikeCompoundName(rawInput)) {
			throw error;
		}
		const nameUrl = `${PUBCHEM_NAME_PNG_BASE}/${encodeURIComponent(rawInput.trim())}/PNG?image_size=large`;
		png = await fetchPubChemPng(nameUrl, { method: "GET", headers: { Accept: "image/png" } }, fetchImpl, timeoutMs);
		source = "pubchem-name";
	}

	try {
		fs.mkdirSync(cacheDir, { recursive: true });
		writeBytesAtomicSync(pngPath, png);
	} catch {
		/* Serving the rendered PNG does not require a writable cache. */
	}
	return { body: png, contentType: "image/png", cacheHit: false, cacheable: true, source };
}

export function createChemRouteHandler(defaults?: ChemRenderOptions) {
	return async function GET(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const rawSmiles = url.searchParams.get("smiles")?.trim() ?? "";
		const label = url.searchParams.get("label")?.trim() ?? undefined;

		if (!rawSmiles) {
			return Response.json({ error: "Missing smiles query parameter" }, { status: 400 });
		}

		try {
			const rendered = await renderChemImage(rawSmiles, { ...defaults, label });
			const body: BodyInit = typeof rendered.body === "string" ? rendered.body : new Uint8Array(rendered.body);
			return new Response(body, {
				status: 200,
				headers: {
					"Content-Type": rendered.contentType,
					"Cache-Control": rendered.cacheable ? CACHE_CONTROL_IMMUTABLE_DAY : CACHE_CONTROL_TRANSIENT,
					"X-Chem-Source": rendered.source,
				},
			});
		} catch (error) {
			console.error("chem-render.PubChem", error instanceof Error ? error.constructor.name : typeof error);
			return Response.json({ error: error instanceof Error ? error.message : String(error) }, {
				status: error instanceof ChemRenderError ? error.status : 502,
			});
		}
	};
}

export const chemImageResponse = createChemRouteHandler();
