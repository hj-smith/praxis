/** Microsoft Edge read-aloud TTS. Ported from Read Frog (https://github.com/mengxi-ream/read-frog,
 *  src/utils/server/edge-tts, GPL-3.0, © Read Frog authors). Unofficial endpoint: a fallback engine, not the primary one. */

import { createHmac, randomUUID } from "node:crypto";
import { edgeVoiceLabel } from "../core/audio-walk.ts";

const TOKEN_URL = "https://dev.microsofttranslator.com/apps/endpoint?api-version=1.0";
const SIGNATURE_APP = "MSTranslatorAndroidApp";
// Public signing material used by the first-party Translator client.
const SIGNING_KEY = Buffer.from("oik6PdDdMnOXemTbwvMn9de/h9lFnfBaCWbGMMZqqoSaQaqUOqjVGm5NqsmjcBI1x+sS9ugjB55HEJWRiFXYFw==", "base64");
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36 Edg/127.0.0.0";
const OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3";
const MAX_CHUNK_BYTES = 1800;

// The first voice in each group is the automatic choice for that language.
const VOICES: Record<string, readonly [string, ...string[]]> = {
	zh: ["zh-CN-XiaoxiaoMultilingualNeural", "zh-CN-XiaoxiaoNeural", "zh-CN-YunxiNeural"],
	"zh-tw": ["zh-TW-YunJheNeural", "zh-TW-HsiaoChenNeural"],
	yue: ["yue-CN-XiaoMinNeural"],
	en: ["en-US-AndrewMultilingualNeural", "en-US-AvaNeural", "en-US-AndrewNeural"],
	ja: ["ja-JP-MasaruMultilingualNeural", "ja-JP-NanamiNeural", "ja-JP-KeitaNeural"],
	ko: ["ko-KR-HyunsuMultilingualNeural", "ko-KR-SunHiNeural", "ko-KR-InJoonNeural"],
	fr: ["fr-FR-RemyMultilingualNeural", "fr-FR-DeniseNeural", "fr-FR-HenriNeural"],
	de: ["de-DE-FlorianMultilingualNeural", "de-DE-KatjaNeural", "de-DE-ConradNeural"],
	es: ["es-ES-TristanMultilingualNeural", "es-ES-ElviraNeural", "es-ES-AlvaroNeural"],
};
// Defaults for the rest of the language picker, without adding them to the settings list.
const OTHER_DEFAULTS: Record<string, string> = {
	it: "it-IT-AlessioMultilingualNeural", pt: "pt-BR-MacerioMultilingualNeural", "pt-pt": "pt-PT-DuarteNeural",
	ru: "ru-RU-DmitryNeural", ar: "ar-SA-HamedNeural", hi: "hi-IN-MadhurNeural",
	vi: "vi-VN-NamMinhNeural", th: "th-TH-NiwatNeural", id: "id-ID-ArdiNeural",
	tr: "tr-TR-AhmetNeural", nl: "nl-NL-MaartenNeural", pl: "pl-PL-MarekNeural",
	uk: "uk-UA-OstapNeural", sv: "sv-SE-MattiasNeural", el: "el-GR-NestorasNeural",
	he: "he-IL-AvriNeural", fa: "fa-IR-FaridNeural", ur: "ur-PK-AsadNeural",
	bn: "bn-BD-NabanitaNeural", ta: "ta-IN-ValluvarNeural", ms: "ms-MY-OsmanNeural",
	tl: "fil-PH-AngeloNeural", fil: "fil-PH-AngeloNeural", sw: "sw-KE-RafikiNeural",
	cs: "cs-CZ-AntoninNeural", hu: "hu-HU-TamasNeural", ro: "ro-RO-EmilNeural",
	da: "da-DK-JeppeNeural", nb: "nb-NO-FinnNeural", fi: "fi-FI-HarriNeural",
};

function voiceLocale(voice: string): string {
	return voice.split("-").slice(0, -1).join("-");
}

function defaultEdgeVoice(lang: string): string {
	const locale = lang.toLowerCase();
	const [language = "", scriptOrRegion = ""] = locale.split("-");
	if (language === "zh" && ["tw", "hant", "hk", "mo"].includes(scriptOrRegion)) return VOICES["zh-tw"]![0];
	return VOICES[language]?.[0] ?? OTHER_DEFAULTS[locale] ?? OTHER_DEFAULTS[language] ?? VOICES.en![0];
}

export function edgeVoices(): { id: string; engine: "edge"; lang: string[]; description: string }[] {
	return Object.values(VOICES).flatMap((voices) => voices.map((voice) => {
		const id = `edge:${voice}`;
		return {
			id,
			engine: "edge",
			lang: [voiceLocale(voice)],
			description: edgeVoiceLabel(id, "zh-CN"),
		};
	}));
}

type EndpointToken = { region: string; token: string; expiresAt: number };
let cachedToken: EndpointToken | undefined;

async function endpointToken(): Promise<EndpointToken> {
	if (cachedToken && Date.now() < cachedToken.expiresAt - 180_000) return cachedToken;

	const date = new Date().toUTCString().replace(/ GMT$/, "").toLowerCase() + " GMT";
	const requestId = randomUUID().replaceAll("-", "");
	const url = encodeURIComponent(TOKEN_URL.slice("https://".length));
	const signature = createHmac("sha256", SIGNING_KEY)
		.update(`${SIGNATURE_APP}${url}${date}${requestId}`.toLowerCase()).digest("base64");
	const response = await fetch(TOKEN_URL, {
		method: "POST",
		headers: {
			"Accept-Language": "zh-Hans",
			"Content-Type": "application/json; charset=utf-8",
			"User-Agent": USER_AGENT,
			"X-ClientVersion": "4.0.530a 5fe1dc6c",
			"X-UserId": "0f04d16a175c411e",
			"X-HomeGeographicRegion": "zh-Hans-CN",
			"X-ClientTraceId": randomUUID().replaceAll("-", ""),
			"X-MT-Signature": `${SIGNATURE_APP}::${signature}::${date}::${requestId}`,
		},
		body: "",
		cache: "no-store",
	});
	if (!response.ok) throw new Error(`Edge TTS token request failed: ${response.status}`);
	const { r: region, t: token } = await response.json() as { r: string; t: string };
	const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as { exp: number };
	cachedToken = { region, token, expiresAt: claims.exp * 1000 };
	return cachedToken;
}

const XML_ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

function escapeXml(text: string): string {
	return text.replace(/[&<>"']/g, (char) => XML_ENTITIES[char]!);
}

function* textChunks(text: string): Generator<string> {
	for (let start = 0; start < text.length;) {
		let end = start;
		let sentenceEnd = 0;
		let wordEnd = 0;
		let bytes = 0;
		// Measure the text after escaping, while splitting the original at code point boundaries.
		for (const char of text.slice(start)) {
			bytes += Buffer.byteLength(XML_ENTITIES[char] ?? char);
			if (bytes > MAX_CHUNK_BYTES) break;
			end += char.length;
			if (bytes < MAX_CHUNK_BYTES * 0.6) continue;
			if (/[。！？.!?]/.test(char)) sentenceEnd = end;
			if (/\s/.test(char)) wordEnd = end;
		}
		const cut = end === text.length ? end : sentenceEnd || wordEnd || end;
		const chunk = text.slice(start, cut).trim();
		if (chunk) yield chunk;
		start = cut;
	}
}

async function synthesizeChunk(ssml: string): Promise<ArrayBuffer> {
	const endpoint = await endpointToken();
	const response = await fetch(`https://${endpoint.region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${endpoint.token}`,
			"Content-Type": "application/ssml+xml",
			"User-Agent": USER_AGENT,
			"X-Microsoft-OutputFormat": OUTPUT_FORMAT,
		},
		body: ssml,
		cache: "no-store",
	});
	if (!response.ok) {
		if ((response.status === 401 || response.status === 403) && cachedToken === endpoint) cachedToken = undefined;
		throw new Error(`Edge TTS synthesis failed: ${response.status}`);
	}
	return response.arrayBuffer();
}

export async function synthesizeEdge(input: { text: string; lang: string; voice?: string; speed?: number }): Promise<{ audio: ArrayBuffer; contentType: string; voice: string }> {
	const voice = input.voice?.replace(/^edge:/, "") || defaultEdgeVoice(input.lang);
	const percent = Math.round(((input.speed ?? 1) - 1) * 100);
	const rate = `${percent >= 0 ? "+" : ""}${percent}%`;
	const text = input.text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, " ").trim();
	const chunks: ArrayBuffer[] = [];
	for (const chunk of textChunks(text)) {
		const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${escapeXml(voiceLocale(voice))}"><voice name="${escapeXml(voice)}"><prosody rate="${rate}">${escapeXml(chunk)}</prosody></voice></speak>`;
		chunks.push(await synthesizeChunk(ssml).catch(() => synthesizeChunk(ssml)));
	}
	const audio = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
	let offset = 0;
	for (const chunk of chunks) {
		audio.set(new Uint8Array(chunk), offset);
		offset += chunk.byteLength;
	}
	return { audio: audio.buffer, contentType: "audio/mpeg", voice };
}
