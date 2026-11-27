import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../../config.ts";
import { resolveCommonChemSmiles } from "../core/visual-blocks.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";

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
	source: "cache-png" | "cache-svg" | "pubchem-smiles" | "pubchem-name" | "fallback-svg";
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

/**
 * Crash-safe atomic binary file write for raw PNG buffers (`writeFileAtomicSync`
 * encodes UTF-8 strings and is used for `.svg` cache entries).
 */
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

function escapeXml(raw: string): string {
	return raw
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/**
 * Formats a chemical formula or condensed structure into SVG `<tspan>` runs
 * with proper numeric subscripts and superscripted ionic charges.
 */
function formatFormulaTspans(raw: string): string {
	const trimmed = raw.trim().slice(0, 42);
	let out = "";
	let dyOffset = 0;

	const setDy = (target: number) => {
		const delta = target - dyOffset;
		dyOffset = target;
		return delta;
	};

	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i]!;
		const prev = i > 0 ? trimmed[i - 1]! : "";
		if (/\d/.test(ch) && /[A-Za-z)\]]/.test(prev)) {
			let digits = ch;
			while (i + 1 < trimmed.length && /\d/.test(trimmed[i + 1]!)) {
				digits += trimmed[++i]!;
			}
			const dy = setDy(5);
			out += `<tspan${dy !== 0 ? ` dy="${dy}"` : ""} font-size="13">${escapeXml(digits)}</tspan>`;
			continue;
		}
		if ((ch === "+" || ch === "-") && prev === "[") {
			const dy = setDy(0);
			out += `<tspan${dy !== 0 ? ` dy="${dy}"` : ""}>${escapeXml(ch)}</tspan>`;
			continue;
		}
		if ((ch === "+" || ch === "-") && i === trimmed.length - 1 && /[A-Za-z0-9\]]/.test(prev)) {
			const dy = setDy(-6);
			out += `<tspan${dy !== 0 ? ` dy="${dy}"` : ""} font-size="13">${ch === "-" ? "−" : "+"}</tspan>`;
			continue;
		}
		const dy = setDy(0);
		const glyph = ch === "-" ? "–" : ch;
		out += `<tspan${dy !== 0 ? ` dy="${dy}"` : ""}>${escapeXml(glyph)}</tspan>`;
	}
	if (dyOffset !== 0) {
		out += `<tspan dy="${-dyOffset}">&#8203;</tspan>`;
	}
	return out;
}

function wrapChemSvg(inner: string, ariaTitle: string, width = 280, height = 164): string {
	return [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(ariaTitle)}">`,
		`<rect width="${width}" height="${height}" fill="#ffffff"/>`,
		`<g font-family="Barlow, 'Noto Sans SC', ui-sans-serif, system-ui, sans-serif">`,
		inner,
		`</g>`,
		`</svg>`,
	].join("");
}

/** Regular hexagon vertices for skeletal aromatic rings. */
function hexagonPoints(cx: number, cy: number, r: number): Array<[number, number]> {
	const pts: Array<[number, number]> = [];
	for (let k = 0; k < 6; k++) {
		const angle = -Math.PI / 2 + (k * Math.PI) / 3;
		pts.push([
			Number((cx + r * Math.cos(angle)).toFixed(2)),
			Number((cy + r * Math.sin(angle)).toFixed(2)),
		]);
	}
	return pts;
}

function drawBenzeneRingSvg(cx: number, cy: number, r: number): string {
	const pts = hexagonPoints(cx, cy, r);
	const poly = pts.map(([x, y]) => `${x},${y}`).join(" ");
	const innerPts = hexagonPoints(cx, cy, r - 7.5);
	const doubleBonds = [0, 2, 4]
		.map((idx) => {
			const [x1, y1] = innerPts[idx]!;
			const [x2, y2] = innerPts[(idx + 1) % 6]!;
			return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#1f2a1f" stroke-width="2.2" stroke-linecap="round"/>`;
		})
		.join("");
	return `<polygon points="${poly}" fill="none" stroke="#1f2a1f" stroke-width="2.4" stroke-linejoin="round"/>${doubleBonds}`;
}

/**
 * Deterministic textbook-grade 2D structural SVG generator used whenever PubChem
 * is offline, times out, or rejects non-SMILES Markush formulas (such as `R-NH2`).
 */
export function synthesizeChemFallbackSvg(rawSmiles: string, label?: string): string {
	const resolved = resolveCommonChemSmiles(rawSmiles);
	const smiles = resolved.smiles.trim();
	const rawTrimmed = rawSmiles.trim();
	const upper = smiles.toUpperCase();
	const rawUpper = rawTrimmed.toUpperCase();
	const ariaTitle = label?.trim() ? `${label.trim()} (${rawTrimmed})` : rawTrimmed || "Chemical structure";

	// 1. Unsubstituted 3-membered oxirane ring (`C1CO1` / `C1OC1`)
	if (smiles === "C1CO1" || smiles === "C1OC1") {
		return wrapChemSvg(
			[
				`<text x="140" y="42" text-anchor="middle" font-size="20" font-weight="700" fill="#c82829">O</text>`,
				`<line x1="131" y1="49" x2="102" y2="103" stroke="#1f2a1f" stroke-width="2.5" stroke-linecap="round"/>`,
				`<line x1="149" y1="49" x2="178" y2="103" stroke="#1f2a1f" stroke-width="2.5" stroke-linecap="round"/>`,
				`<line x1="106" y1="108" x2="174" y2="108" stroke="#1f2a1f" stroke-width="2.5" stroke-linecap="round"/>`,
				`<text x="86" y="126" text-anchor="middle" font-size="16" font-weight="600" fill="#1f2a1f">H<tspan dy="4" font-size="12">2</tspan><tspan dy="-4">C</tspan></text>`,
				`<text x="195" y="126" text-anchor="middle" font-size="16" font-weight="600" fill="#1f2a1f">CH<tspan dy="4" font-size="12">2</tspan></text>`,
			].join(""),
			ariaTitle,
		);
	}

	// 2. Substituted epoxide / oxirane (`CC1CO1`, `ClCC1CO1`, or short `*C1CO1`)
	if (smiles === "CC1CO1" || smiles === "ClCC1CO1" || /^[A-Za-z0-9]{1,4}C1CO1$/.test(smiles)) {
		const isChloro = smiles.startsWith("Cl");
		const prefixLabel = isChloro ? "Cl" : smiles === "CC1CO1" ? "R / H3C" : smiles.replace(/C1CO1$/, "");
		return wrapChemSvg(
			[
				`<text x="172" y="40" text-anchor="middle" font-size="20" font-weight="700" fill="#c82829">O</text>`,
				`<line x1="163" y1="47" x2="136" y2="99" stroke="#1f2a1f" stroke-width="2.5" stroke-linecap="round"/>`,
				`<line x1="181" y1="47" x2="208" y2="99" stroke="#1f2a1f" stroke-width="2.5" stroke-linecap="round"/>`,
				`<line x1="136" y1="99" x2="208" y2="99" stroke="#1f2a1f" stroke-width="2.5" stroke-linecap="round"/>`,
				// Substituent bond at 120°
				`<line x1="136" y1="99" x2="92" y2="124" stroke="#1f2a1f" stroke-width="2.5" stroke-linecap="round"/>`,
				isChloro
					? `<line x1="92" y1="124" x2="58" y2="105" stroke="#1f2a1f" stroke-width="2.5" stroke-linecap="round"/><text x="43" y="106" text-anchor="middle" font-size="17" font-weight="700" fill="#2f7d32">Cl</text>`
					: `<text x="64" y="133" text-anchor="middle" font-size="16" font-weight="600" fill="#1f2a1f">${
							smiles === "CC1CO1"
								? `H<tspan dy="4" font-size="12">3</tspan><tspan dy="-4">C</tspan>`
								: formatFormulaTspans(prefixLabel)
						}</text>`,
				`<text x="223" y="117" text-anchor="middle" font-size="15" font-weight="600" fill="#1f2a1f">CH<tspan dy="4" font-size="11">2</tspan></text>`,
			].join(""),
			ariaTitle,
		);
	}

	// 3. DGEBA / diepoxide (`...OCC2CO2...OCC4CO4...`)
	if (smiles.includes("OCC2CO2") && smiles.includes("OCC4CO4")) {
		return wrapChemSvg(
			[
				// Left oxirane
				`<text x="34" y="54" text-anchor="middle" font-size="14" font-weight="700" fill="#c82829">O</text>`,
				`<polygon points="22,82 46,82 34,58" fill="none" stroke="#1f2a1f" stroke-width="2.1" stroke-linejoin="round"/>`,
				`<line x1="46" y1="82" x2="66" y2="94" stroke="#1f2a1f" stroke-width="2.1"/>`,
				`<text x="76" y="99" text-anchor="middle" font-size="14" font-weight="700" fill="#c82829">O</text>`,
				`<line x1="86" y1="94" x2="102" y2="84" stroke="#1f2a1f" stroke-width="2.1"/>`,
				// Left phenylene
				drawBenzeneRingSvg(124, 84, 22),
				// Central isopropylidene C(CH3)2
				`<line x1="146" y1="84" x2="168" y2="70" stroke="#1f2a1f" stroke-width="2.1"/>`,
				`<line x1="168" y1="70" x2="160" y2="46" stroke="#1f2a1f" stroke-width="2.1"/>`,
				`<line x1="168" y1="70" x2="176" y2="46" stroke="#1f2a1f" stroke-width="2.1"/>`,
				`<line x1="168" y1="70" x2="190" y2="84" stroke="#1f2a1f" stroke-width="2.1"/>`,
				// Right phenylene
				drawBenzeneRingSvg(212, 84, 22),
				`<line x1="234" y1="84" x2="250" y2="94" stroke="#1f2a1f" stroke-width="2.1"/>`,
				`<text x="260" y="99" text-anchor="middle" font-size="14" font-weight="700" fill="#c82829">O</text>`,
				`<line x1="270" y1="94" x2="290" y2="82" stroke="#1f2a1f" stroke-width="2.1"/>`,
				// Right oxirane
				`<polygon points="290,82 314,82 302,58" fill="none" stroke="#1f2a1f" stroke-width="2.1" stroke-linejoin="round"/>`,
				`<text x="302" y="54" text-anchor="middle" font-size="14" font-weight="700" fill="#c82829">O</text>`,
			].join(""),
			ariaTitle,
			336,
			152,
		);
	}

	// 4. Benzene & Styrene (`c1ccccc1`, `C1=CC=CC=C1`, `C=Cc1ccccc1`)
	if (smiles === "c1ccccc1" || upper === "C1=CC=CC=C1" || smiles === "C=Cc1ccccc1") {
		const isStyrene = smiles === "C=Cc1ccccc1";
		return wrapChemSvg(
			[
				drawBenzeneRingSvg(isStyrene ? 116 : 140, 92, 42),
				isStyrene
					? [
							`<line x1="152" y1="71" x2="184" y2="52" stroke="#1f2a1f" stroke-width="2.4" stroke-linecap="round"/>`,
							`<line x1="184" y1="50" x2="218" y2="69" stroke="#1f2a1f" stroke-width="2.3" stroke-linecap="round"/>`,
							`<line x1="181" y1="56" x2="215" y2="75" stroke="#1f2a1f" stroke-width="2.3" stroke-linecap="round"/>`,
							`<text x="235" y="82" text-anchor="middle" font-size="15" font-weight="600" fill="#1f2a1f">CH<tspan dy="4" font-size="11">2</tspan></text>`,
						].join("")
					: "",
			].join(""),
			ariaTitle,
		);
	}

	// 5. Ring-opened beta-hydroxy secondary amine (`CCNCC(C)O`)
	if (smiles === "CCNCC(C)O") {
		return wrapChemSvg(
			[
				`<text x="42" y="106" text-anchor="middle" font-size="15" font-weight="600" fill="#1f2a1f">R</text>`,
				`<line x1="54" y1="100" x2="86" y2="82" stroke="#1f2a1f" stroke-width="2.4" stroke-linecap="round"/>`,
				`<text x="102" y="84" text-anchor="middle" font-size="16" font-weight="700" fill="#1d5fa7">NH</text>`,
				`<line x1="118" y1="82" x2="150" y2="102" stroke="#1f2a1f" stroke-width="2.4" stroke-linecap="round"/>`,
				`<line x1="150" y1="102" x2="188" y2="80" stroke="#1f2a1f" stroke-width="2.4" stroke-linecap="round"/>`,
				`<line x1="188" y1="80" x2="188" y2="48" stroke="#1f2a1f" stroke-width="2.4" stroke-linecap="round"/>`,
				`<text x="194" y="42" text-anchor="middle" font-size="16" font-weight="700" fill="#c82829">OH</text>`,
				`<line x1="188" y1="80" x2="224" y2="101" stroke="#1f2a1f" stroke-width="2.4" stroke-linecap="round"/>`,
				`<text x="242" y="110" text-anchor="middle" font-size="15" font-weight="600" fill="#1f2a1f">CH<tspan dy="4" font-size="11">3</tspan></text>`,
			].join(""),
			ariaTitle,
		);
	}

	// 6. Primary amine (`R-NH2`, `RNH2`, `CCN`, `N`, `NH3`, `H2N-R-NH2`)
	if (
		rawUpper === "R-NH2" ||
		rawUpper === "RNH2" ||
		smiles === "CCN" ||
		smiles === "N" ||
		rawUpper === "H2N-R-NH2" ||
		/^R\d*'*-?NH2$/i.test(rawTrimmed)
	) {
		if (smiles === "N") {
			return wrapChemSvg(
				[
					`<circle cx="136" cy="52" r="2" fill="#1d5fa7"/>`,
					`<circle cx="144" cy="52" r="2" fill="#1d5fa7"/>`,
					`<text x="140" y="76" text-anchor="middle" font-size="22" font-weight="700" fill="#1d5fa7">N</text>`,
					`<line x1="128" y1="82" x2="100" y2="108" stroke="#1f2a1f" stroke-width="2.4" stroke-linecap="round"/>`,
					`<line x1="140" y1="84" x2="140" y2="118" stroke="#1f2a1f" stroke-width="2.4" stroke-linecap="round"/>`,
					`<line x1="152" y1="82" x2="180" y2="108" stroke="#1f2a1f" stroke-width="2.4" stroke-linecap="round"/>`,
					`<text x="90" y="122" text-anchor="middle" font-size="16" font-weight="600" fill="#1f2a1f">H</text>`,
					`<text x="140" y="136" text-anchor="middle" font-size="16" font-weight="600" fill="#1f2a1f">H</text>`,
					`<text x="190" y="122" text-anchor="middle" font-size="16" font-weight="600" fill="#1f2a1f">H</text>`,
				].join(""),
				ariaTitle,
			);
		}
		const isEthyl = smiles === "CCN" && !/^R/i.test(rawTrimmed);
		return wrapChemSvg(
			[
				isEthyl
					? [
							`<text x="58" y="108" text-anchor="middle" font-size="16" font-weight="600" fill="#1f2a1f">H<tspan dy="4" font-size="12">3</tspan><tspan dy="-4">C</tspan></text>`,
							`<line x1="78" y1="100" x2="122" y2="74" stroke="#1f2a1f" stroke-width="2.5" stroke-linecap="round"/>`,
							`<line x1="122" y1="74" x2="166" y2="98" stroke="#1f2a1f" stroke-width="2.5" stroke-linecap="round"/>`,
						].join("")
					: [
							`<text x="76" y="108" text-anchor="middle" font-size="20" font-weight="700" fill="#1f2a1f">R</text>`,
							`<line x1="94" y1="99" x2="158" y2="78" stroke="#1f2a1f" stroke-width="2.5" stroke-linecap="round"/>`,
						].join(""),
				`<circle cx="${isEthyl ? 186 : 180}" cy="${isEthyl ? 82 : 56}" r="2" fill="#1d5fa7"/>`,
				`<circle cx="${isEthyl ? 194 : 188}" cy="${isEthyl ? 82 : 56}" r="2" fill="#1d5fa7"/>`,
				`<text x="${isEthyl ? 198 : 192}" y="${isEthyl ? 106 : 80}" text-anchor="middle" font-size="20" font-weight="700" fill="#1d5fa7">NH<tspan dy="5" font-size="14">2</tspan></text>`,
			].join(""),
			ariaTitle,
		);
	}

	// 7. `C=C` double bond / Acrylate / MMA (`C=C`, `C=CC(=O)OC`, `CC(=C)C(=O)OC`)
	if (
		smiles === "C=C" ||
		smiles === "C=CC(=O)OC" ||
		smiles === "CC(=C)C(=O)OC" ||
		/^C=C[A-Za-z0-9(=)]*$/.test(smiles)
	) {
		if (smiles === "C=CC(=O)OC" || smiles === "CC(=C)C(=O)OC") {
			const isMma = smiles === "CC(=C)C(=O)OC";
			return wrapChemSvg(
				[
					`<text x="48" y="106" text-anchor="middle" font-size="16" font-weight="600" fill="#1f2a1f">H<tspan dy="4" font-size="12">2</tspan><tspan dy="-4">C</tspan></text>`,
					// C=C double bond
					`<line x1="70" y1="96" x2="116" y2="96" stroke="#1f2a1f" stroke-width="2.4" stroke-linecap="round"/>`,
					`<line x1="70" y1="103" x2="116" y2="103" stroke="#1f2a1f" stroke-width="2.4" stroke-linecap="round"/>`,
					isMma
						? `<line x1="118" y1="99" x2="118" y2="62" stroke="#1f2a1f" stroke-width="2.3" stroke-linecap="round"/><text x="118" y="54" text-anchor="middle" font-size="14" font-weight="600" fill="#1f2a1f">CH<tspan dy="4" font-size="11">3</tspan></text>`
						: "",
					// Single bond to carbonyl C
					`<line x1="118" y1="99" x2="162" y2="118" stroke="#1f2a1f" stroke-width="2.4" stroke-linecap="round"/>`,
					// Carbonyl =O
					`<line x1="159" y1="118" x2="159" y2="78" stroke="#1f2a1f" stroke-width="2.2" stroke-linecap="round"/>`,
					`<line x1="165" y1="118" x2="165" y2="78" stroke="#1f2a1f" stroke-width="2.2" stroke-linecap="round"/>`,
					`<text x="162" y="70" text-anchor="middle" font-size="17" font-weight="700" fill="#c82829">O</text>`,
					// Ester -OCH3
					`<line x1="162" y1="118" x2="196" y2="100" stroke="#1f2a1f" stroke-width="2.4" stroke-linecap="round"/>`,
					`<text x="224" y="102" text-anchor="middle" font-size="16" font-weight="700" fill="#c82829">OCH<tspan dy="4" font-size="12">3</tspan></text>`,
				].join(""),
				ariaTitle,
			);
		}
		return wrapChemSvg(
			[
				// Planar alkene C=C geometry
				`<line x1="108" y1="79" x2="172" y2="79" stroke="#1f2a1f" stroke-width="2.5" stroke-linecap="round"/>`,
				`<line x1="108" y1="87" x2="172" y2="87" stroke="#1f2a1f" stroke-width="2.5" stroke-linecap="round"/>`,
				`<line x1="106" y1="83" x2="78" y2="55" stroke="#1f2a1f" stroke-width="2.3" stroke-linecap="round"/>`,
				`<line x1="106" y1="83" x2="78" y2="111" stroke="#1f2a1f" stroke-width="2.3" stroke-linecap="round"/>`,
				`<line x1="174" y1="83" x2="202" y2="55" stroke="#1f2a1f" stroke-width="2.3" stroke-linecap="round"/>`,
				`<line x1="174" y1="83" x2="202" y2="111" stroke="#1f2a1f" stroke-width="2.3" stroke-linecap="round"/>`,
				`<text x="66" y="53" text-anchor="middle" font-size="16" font-weight="600" fill="#1f2a1f">H</text>`,
				`<text x="66" y="122" text-anchor="middle" font-size="16" font-weight="600" fill="#1f2a1f">H</text>`,
				`<text x="214" y="53" text-anchor="middle" font-size="16" font-weight="600" fill="#1f2a1f">H</text>`,
				`<text x="216" y="122" text-anchor="middle" font-size="15" font-weight="600" fill="#1f2a1f">${
					smiles === "C=C" ? "H" : formatFormulaTspans(smiles.slice(3))
				}</text>`,
			].join(""),
			ariaTitle,
		);
	}

	// 8. Water / Ethanol / Acetic Acid quick structural formulas
	if (smiles === "O") {
		return wrapChemSvg(
			[
				`<text x="140" y="72" text-anchor="middle" font-size="22" font-weight="700" fill="#c82829">O</text>`,
				`<line x1="126" y1="78" x2="96" y2="108" stroke="#1f2a1f" stroke-width="2.5" stroke-linecap="round"/>`,
				`<line x1="154" y1="78" x2="184" y2="108" stroke="#1f2a1f" stroke-width="2.5" stroke-linecap="round"/>`,
				`<text x="84" y="123" text-anchor="middle" font-size="18" font-weight="600" fill="#1f2a1f">H</text>`,
				`<text x="196" y="123" text-anchor="middle" font-size="18" font-weight="600" fill="#1f2a1f">H</text>`,
			].join(""),
			ariaTitle,
		);
	}
	if (smiles === "CCO") {
		return wrapChemSvg(
			[
				`<line x1="66" y1="104" x2="118" y2="74" stroke="#1f2a1f" stroke-width="2.5" stroke-linecap="round"/>`,
				`<line x1="118" y1="74" x2="170" y2="104" stroke="#1f2a1f" stroke-width="2.5" stroke-linecap="round"/>`,
				`<text x="196" y="110" text-anchor="middle" font-size="18" font-weight="700" fill="#c82829">OH</text>`,
			].join(""),
			ariaTitle,
		);
	}

	// 9. Generic subscripted formula / SMILES structural badge (guaranteed crisp visual fallback)
	const displayPrimary = rawTrimmed || smiles || "Structure";
	const fontSize = displayPrimary.length > 26 ? 14 : displayPrimary.length > 16 ? 17 : 21;
	const subtitle =
		label?.trim() && label.trim() !== displayPrimary
			? label.trim().slice(0, 36)
			: resolved.defaultLabel && resolved.defaultLabel !== displayPrimary
				? resolved.defaultLabel.slice(0, 36)
				: "";

	return wrapChemSvg(
		[
			// Subtle geometric skeletal bond emblem above formula
			`<g opacity="0.88">`,
			`<polygon points="140,22 156,31 156,49 140,58 124,49 124,31" fill="none" stroke="#53614f" stroke-width="1.8" stroke-linejoin="round"/>`,
			`<circle cx="140" cy="40" r="9" fill="none" stroke="#53614f" stroke-width="1.4" stroke-dasharray="3 2.5"/>`,
			`<line x1="156" y1="31" x2="172" y2="22" stroke="#53614f" stroke-width="1.8" stroke-linecap="round"/>`,
			`<circle cx="175" cy="20" r="3" fill="#2a7ab0"/>`,
			`</g>`,
			`<text x="140" y="${subtitle ? 98 : 106}" text-anchor="middle" font-size="${fontSize}" font-weight="600" fill="#1f2a1f">${formatFormulaTspans(displayPrimary)}</text>`,
			subtitle
				? `<text x="140" y="128" text-anchor="middle" font-size="12.5" fill="#53614f">${escapeXml(subtitle)}</text>`
				: "",
		].join(""),
		ariaTitle,
	);
}

async function fetchPubChemPng(
	url: string,
	init: RequestInit,
	fetchImpl: typeof fetch,
	timeoutMs: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; status: number | null }> {
	try {
		const res = await fetchImpl(url, {
			...init,
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) {
			return { ok: false, status: res.status };
		}
		const buf = new Uint8Array(await res.arrayBuffer());
		if (!isValidPngBytes(buf)) {
			return { ok: false, status: 502 };
		}
		return { ok: true, bytes: buf };
	} catch {
		return { ok: false, status: null };
	}
}

/**
 * Renders a chemical species (SMILES or common name) to cached PubChem 2D PNG,
 * degrading deterministically to a crisp synthesized 2D structural SVG when
 * offline or given non-PubChem Markush notation (`R-NH2`, etc.).
 */
export async function renderChemImage(
	rawInput: string,
	options?: ChemRenderOptions & { label?: string },
): Promise<ChemRenderResult> {
	const cacheDir = options?.cacheDir ?? PATHS.chemCache;
	const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
	const timeoutMs = options?.timeoutMs ?? DEFAULT_PUBCHEM_TIMEOUT_MS;
	const label = options?.label?.trim();

	const resolved = resolveCommonChemSmiles(rawInput);
	const smiles = resolved.smiles.trim();
	const pngKey = chemCacheKey(smiles);
	const svgKey = chemCacheKey(smiles, label);
	const pngPath = path.join(cacheDir, `${pngKey}.png`);
	const svgPath = path.join(cacheDir, `${svgKey}.svg`);
	const bareSvgPath = path.join(cacheDir, `${pngKey}.svg`);

	// 1. Serve immediately from disk cache if available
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
		/* proceed to live fetch / synthesis */
	}

	// 2. Fetch 2D skeletal PNG from PubChem PUG REST (SMILES POST first)
	const smilesAttempt = await fetchPubChemPng(
		PUBCHEM_SMILES_PNG_URL,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Accept: "image/png",
			},
			body: `smiles=${encodeURIComponent(smiles)}`,
		},
		fetchImpl,
		timeoutMs,
	);

	if (smilesAttempt.ok) {
		try {
			fs.mkdirSync(cacheDir, { recursive: true });
			writeBytesAtomicSync(pngPath, smilesAttempt.bytes);
		} catch {
			/* serving in-memory PNG still succeeds even if cache dir is read-only */
		}
		return {
			body: smilesAttempt.bytes,
			contentType: "image/png",
			cacheHit: false,
			cacheable: true,
			source: "pubchem-smiles",
		};
	}

	// 3. If SMILES failed with client status (4xx) and input looks like a compound name, try PubChem name GET
	let finalFailureStatus = smilesAttempt.status;
	if (smilesAttempt.status !== null && smilesAttempt.status >= 400 && smilesAttempt.status < 500 && looksLikeCompoundName(rawInput)) {
		const nameUrl = `${PUBCHEM_NAME_PNG_BASE}/${encodeURIComponent(rawInput.trim())}/PNG?image_size=large`;
		const nameAttempt = await fetchPubChemPng(
			nameUrl,
			{ method: "GET", headers: { Accept: "image/png" } },
			fetchImpl,
			timeoutMs,
		);
		if (nameAttempt.ok) {
			try {
				fs.mkdirSync(cacheDir, { recursive: true });
				writeBytesAtomicSync(pngPath, nameAttempt.bytes);
			} catch {
				/* ignore cache write failure */
			}
			return {
				body: nameAttempt.bytes,
				contentType: "image/png",
				cacheHit: false,
				cacheable: true,
				source: "pubchem-name",
			};
		}
		finalFailureStatus = nameAttempt.status;
	}

	// 4. Deterministic Offline Fallback SVG — never return a broken image
	const fallbackSvg = synthesizeChemFallbackSvg(rawInput, label);
	const deterministicClientMiss = finalFailureStatus !== null && finalFailureStatus >= 400 && finalFailureStatus < 500;
	if (deterministicClientMiss) {
		try {
			fs.mkdirSync(cacheDir, { recursive: true });
			writeFileAtomicSync(svgPath, fallbackSvg, { allowInPlaceFallback: true });
		} catch {
			/* ignore cache write failure */
		}
	}

	return {
		body: fallbackSvg,
		contentType: "image/svg+xml; charset=utf-8",
		cacheHit: false,
		cacheable: deterministicClientMiss,
		source: "fallback-svg",
	};
}

export function createChemRouteHandler(defaults?: ChemRenderOptions) {
	return async function GET(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const rawSmiles = url.searchParams.get("smiles")?.trim() ?? "";
		const label = url.searchParams.get("label")?.trim() ?? undefined;

		if (!rawSmiles) {
			return Response.json({ error: "Missing smiles query parameter" }, { status: 400 });
		}
		if (rawSmiles.length > 2000) {
			return Response.json({ error: "SMILES parameter exceeds maximum length" }, { status: 400 });
		}

		const rendered = await renderChemImage(rawSmiles, { ...defaults, label });
		const body: BodyInit =
			typeof rendered.body === "string"
				? rendered.body
				: new Uint8Array(rendered.body);

		return new Response(body, {
			status: 200,
			headers: {
				"Content-Type": rendered.contentType,
				"Cache-Control": rendered.cacheable ? CACHE_CONTROL_IMMUTABLE_DAY : CACHE_CONTROL_TRANSIENT,
				"X-Chem-Source": rendered.source,
			},
		});
	};
}

export const chemImageResponse = createChemRouteHandler();
