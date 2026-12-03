import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import { resolveCommonChemSmiles } from "../core/visual-blocks.ts";

const PUBCHEM_COMPOUND_BASE = "https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound";
const PUBCHEM_SMILES_PNG_URL =
	PUBCHEM_COMPOUND_BASE + "/smiles/PNG?image_size=large";
const PUBCHEM_NAME_PNG_BASE =
	PUBCHEM_COMPOUND_BASE + "/name";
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
	source: "cache-png" | "cache-svg" | "pubchem-smiles" | "pubchem-name" | "cache-compact";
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

function pubChemRecord(
	rawInput: string,
	record: string,
	options: ChemRenderOptions,
): Promise<Response> {
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	const signal = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_PUBCHEM_TIMEOUT_MS);
	const smiles = resolveCommonChemSmiles(rawInput).smiles;
	return fetchImpl(`${PUBCHEM_COMPOUND_BASE}/smiles/${record}`, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ smiles }),
		signal,
	}).then(response => {
		if ((response.status === 400 || response.status === 404) && looksLikeCompoundName(smiles)) {
			return fetchImpl(`${PUBCHEM_NAME_PNG_BASE}/${encodeURIComponent(smiles)}/${record}`, { signal });
		}
		return response;
	});
}

async function molecularFormula(rawInput: string, options: ChemRenderOptions): Promise<string | undefined> {
	const cacheDir = options.cacheDir ?? PATHS.chemCache;
	const smiles = resolveCommonChemSmiles(rawInput).smiles;
	const file = path.join(cacheDir, chemCacheKey(smiles) + ".formula");
	try {
		const cached = fs.readFileSync(file, "utf-8").trim();
		if (cached) return cached;
	} catch { /* Look up the formula when there is no cached result. */ }

	const response = await pubChemRecord(rawInput, "property/MolecularFormula/JSON", options);
	if (!response.ok) return;
	const data = await response.json() as { PropertyTable?: { Properties?: Array<{ MolecularFormula?: unknown }> } };
	const formula = data.PropertyTable?.Properties?.[0]?.MolecularFormula;
	if (typeof formula !== "string" || !formula.trim()) return;
	try {
		fs.mkdirSync(cacheDir, { recursive: true });
		writeBytesAtomicSync(file, new TextEncoder().encode(formula));
	} catch { /* The property is still available without a writable cache. */ }
	return formula;
}

// PubChem's 300 px depictions normally draw a bond at about 34 px. Larger
// structures are fitted to the canvas. Recover their scale from the heavy-atom
// coordinates in the same PubChem 2D record when the drawing fills an axis.
const PUBCHEM_BOND_PX = 34;

async function fittedDepictionScale(
	rawInput: string, width: number, height: number, options: ChemRenderOptions,
): Promise<number | undefined> {
	if (Math.max(width, height) < 238) return 1;
	try {
		const response = await pubChemRecord(rawInput, "SDF?record_type=2d", options);
		if (!response.ok) return;
		const lines = (await response.text()).split(/\r?\n/);
		const counts = lines[3] ?? "";
		if (!counts.includes("V2000")) return;
		const atomCount = Number(counts.slice(0, 3).trim());
		const bonds = Number(counts.slice(3, 6).trim());
		const atoms = lines.slice(4, 4 + atomCount).map(line => ({
			x: Number(line.slice(0, 10)), y: Number(line.slice(10, 20)), element: line.slice(31, 34).trim(),
		}));
		const heavy = atoms.filter(atom => atom.element && atom.element !== "H");
		if (heavy.length < 2) return;
		const xs = heavy.map(atom => atom.x);
		const ys = heavy.map(atom => atom.y);
		const lengths = lines.slice(4 + atomCount, 4 + atomCount + bonds).flatMap(line => {
			const a = atoms[Number(line.slice(0, 3).trim()) - 1];
			const b = atoms[Number(line.slice(3, 6).trim()) - 1];
			if (!a || !b || a.element === "H" || b.element === "H") return [];
			return [Math.hypot(a.x - b.x, a.y - b.y)];
		}).filter(length => Number.isFinite(length) && length > 0).sort((a, b) => a - b);
		const bond = lengths[Math.floor(lengths.length / 2)];
		const xSpan = Math.max(...xs) - Math.min(...xs);
		const ySpan = Math.max(...ys) - Math.min(...ys);
		const drawnBond = (width >= height ? width / xSpan : height / ySpan) * (bond ?? 0);
		if (!Number.isFinite(drawnBond) || drawnBond <= 0) return;
		return Math.max(1, Math.min(8, PUBCHEM_BOND_PX / drawnBond));
	} catch {
		// Keep the original depiction readable when its optional 2D record is unavailable.
		return;
	}
}

async function compactPng(
	bytes: Uint8Array, rawInput: string, options: ChemRenderOptions,
): Promise<{ body: Uint8Array; cacheable: boolean }> {
	const photon = await import("@silvia-odwyer/photon-node");
	const image = photon.PhotonImage.new_from_byteslice(bytes);
	const width = image.get_width();
	const height = image.get_height();
	const pixels = image.get_raw_pixels();
	image.free();

	// PubChem's indexed PNGs use an opaque neutral matte (often #f5f5f5).
	const matte = pixels[3] === 255 && pixels[0] === pixels[1] && pixels[0] === pixels[2] && pixels[0]! >= 240
		? pixels[0]
		: undefined;
	let left = width;
	let right = -1;
	let top = height;
	let bottom = -1;
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const i = (y * width + x) * 4;
			if (matte !== undefined) {
				const ink = matte - Math.min(matte, pixels[i]!, pixels[i + 1]!, pixels[i + 2]!);
				pixels[i + 3] = Math.round(pixels[i + 3]! * ink / matte);
				// Reverse the matte while retaining the colors of anti-aliased atoms.
				for (let channel = 0; ink > 0 && channel < 3; channel++) {
					const color = matte - (matte - pixels[i + channel]!) * matte / ink;
					pixels[i + channel] = Math.round(Math.min(255, Math.max(0, color)));
				}
			}
			if (pixels[i + 3]! < 4) continue;
			left = Math.min(left, x);
			right = Math.max(right, x);
			top = Math.min(top, y);
			bottom = Math.max(bottom, y);
		}
	}
	if (right < left) return { body: bytes, cacheable: false };
	const scale = await fittedDepictionScale(rawInput, right - left + 1, bottom - top + 1, options);
	const padding = 4;
	const cropWidth = right - left + 1 + padding * 2;
	const cropHeight = bottom - top + 1 + padding * 2;
	const rgba = new Uint8Array(cropWidth * cropHeight * 4);
	for (let y = top; y <= bottom; y++) {
		const rowStart = (y * width + left) * 4;
		rgba.set(pixels.subarray(rowStart, rowStart + (right - left + 1) * 4), ((y - top + padding) * cropWidth + padding) * 4);
	}
	const cropped = new photon.PhotonImage(rgba, cropWidth, cropHeight);
	try {
		if (scale === undefined || scale === 1) return { body: cropped.get_bytes(), cacheable: scale !== undefined };
		const scaled = photon.resize(cropped, Math.round(cropWidth * scale), Math.round(cropHeight * scale), photon.SamplingFilter.Lanczos3);
		try {
			return { body: scaled.get_bytes(), cacheable: true };
		} finally {
			scaled.free();
		}
	} finally {
		cropped.free();
	}
}

async function renderCompactChemImage(
	rawInput: string, options: ChemRenderOptions & { label?: string },
): Promise<ChemRenderResult> {
	const cacheDir = options.cacheDir ?? PATHS.chemCache;
	const key = chemCacheKey(resolveCommonChemSmiles(rawInput).smiles, "compact-34px");
	const compactPath = path.join(cacheDir, `${key}.png`);
	try {
		const cached = fs.readFileSync(compactPath);
		if (isValidPngBytes(cached)) return {
			body: cached, contentType: "image/png", cacheHit: true, cacheable: true, source: "cache-compact",
		};
	} catch { /* Continue without a disk cache hit. */ }

	const raw = await renderChemImage(rawInput, options);
	if (typeof raw.body === "string") return raw;
	const compact = await compactPng(raw.body, rawInput, options);
	if (compact.cacheable) {
		try {
			fs.mkdirSync(cacheDir, { recursive: true });
			writeBytesAtomicSync(compactPath, compact.body);
		} catch { /* The response works without a writable cache. */ }
	}
	return { ...raw, ...compact };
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
			const options = { ...defaults, label };
			const view = url.searchParams.get("view");
			if (view === "formula") {
				const formula = await molecularFormula(rawSmiles, options);
				return Response.json({ formula: formula ?? null }, {
					headers: { "Cache-Control": formula ? CACHE_CONTROL_IMMUTABLE_DAY : CACHE_CONTROL_TRANSIENT },
				});
			}
			const rendered = await (view === "compact" ? renderCompactChemImage : renderChemImage)(rawSmiles, options);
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
