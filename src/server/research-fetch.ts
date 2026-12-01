import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { parseHTML } from "linkedom";
import type { ResearchPage } from "../core/learning-card.ts";

export const RESEARCH_UA = "LearnHarnessResearch/1.0 (+https://github.com/amosblomqvist/learnharness)";
export const PAGE_CHARS = 12000;
const OMITTED = "（以下省略）";
export function truncateResearchText(text: string, limit: number): string {
	return text.length > limit ? text.slice(0, limit - OMITTED.length) + OMITTED : text;
}
/** Block local/private destinations; public-site proxy DNS mappings remain usable. */
export function publicAddress(address: string): boolean {
 if (isIP(address) === 4) {
  const [a, b] = address.split(".").map(Number);
  return !(a === 0 || a === 10 || a === 127 || (a === 100 && b! >= 64 && b! <= 127) ||
   (a === 169 && b === 254) || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168));
 }
 if (isIP(address) === 6) {
  const normalized = new URL(`http://[${address}]/`).hostname.slice(1, -1).toLowerCase();
  const mapped = normalized.match(/^::ffff:([0-9a-f]+):([0-9a-f]+)$/);
  if (mapped) { const value = parseInt(mapped[1]!, 16) * 65536 + parseInt(mapped[2]!, 16); return publicAddress([value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join(".")); }
  const sixToFour = normalized.match(/^2002:([0-9a-f]+):([0-9a-f]+):/);
  if (sixToFour) { const value = parseInt(sixToFour[1]!, 16) * 65536 + parseInt(sixToFour[2]!, 16); return publicAddress([value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join(".")); }
  return normalized !== "::" && normalized !== "::1" && !/^(f[cd]|fe[89ab])/.test(normalized);
 }
 return false;
}
export function researchUrl(value: string) {
	const url = new URL(value);
	const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (!/^https?:$/.test(url.protocol)) throw new Error(`只抓取 HTTP 或 HTTPS 地址：${url.origin === "null" ? url.protocol : url.origin}`);
	if (url.href.split("/")[2]?.includes("@")) throw new Error(`不抓取含登录凭据的网址：${url.origin}`);
	if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/.test(host) || (isIP(host) && !publicAddress(host))) {
		throw new Error(`不抓取局域网或本机地址：${url.href}`);
	}
	url.hash = ""; return url;
}
export interface WireResponse { status: number; headers: Record<string, string | undefined>; body: string }
export interface FetchNetwork {
	resolve: (host: string) => Promise<Array<{ address: string; family: number }>>;
	request: (url: URL, address: { address: string; family: number }, signal: AbortSignal) => Promise<WireResponse>;
}
const network: FetchNetwork = {
	resolve: host => lookup(host, { all: true, verbatim: true }),
	request: (url, address, signal) => new Promise((resolve, reject) => {
		const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
			signal, headers: { "User-Agent": RESEARCH_UA, Accept: "text/html,text/plain;q=0.9", "Accept-Encoding": "identity" },
			// Pin the validated DNS result while retaining the original Host and TLS SNI.
			lookup: (_host, options, callback) => {
				if (options.all) callback(null, [address]); else callback(null, address.address, address.family);
			},
		}, response => {
			const chunks: string[] = [];
			response.setEncoding("utf8");
			response.on("error", reject);
			response.on("data", (chunk: string) => chunks.push(chunk));
			response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: Object.fromEntries(Object.entries(response.headers).map(([key, value]) => [key, String(value ?? "")])), body: chunks.join("") }));
		});
		request.on("error", reject); request.end();
	}),
};
async function aborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) throw new Error("Research fetch timeout");
	let listener: () => void = () => {};
	try { return await Promise.race([work, new Promise<never>((_, reject) => { listener = () => reject(new Error("Research fetch timeout")); signal.addEventListener("abort", listener, { once: true }); })]); }
	finally { signal.removeEventListener("abort", listener); }
}
export function createResearchFetcher(wire: FetchNetwork = network, clock = Date.now) {
	async function get(url: URL, signal: AbortSignal) {
		const host = url.hostname.replace(/^\[|\]$/g, "");
		const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await aborted(wire.resolve(host), signal);
		if (!addresses.length) throw new Error(`网址没有可用的 DNS 地址：${url.href}`);
		if (addresses.some(value => !publicAddress(value.address))) throw new Error(`不抓取解析到局域网或本机地址的网址：${url.href}`);
		return aborted(wire.request(url, addresses[0]!, signal), signal);
	}
	return async (value: string): Promise<ResearchPage> => {
		const signal = AbortSignal.timeout(10000); let url = researchUrl(value);
		for (let redirects = 0; redirects <= 3; redirects++) {
			const response = await get(url, signal);
			if ([301, 302, 303, 307, 308].includes(response.status)) { url = researchUrl(new URL(response.headers.location ?? "", url).href); continue; }
			if (response.status < 200 || response.status >= 300) throw new Error(`Research HTTP ${response.status}`);
			const type = response.headers["content-type"] ?? "";
			if (!/^(text\/(html|plain|markdown)|application\/xhtml\+xml)\b/i.test(type)) throw new Error("Unsupported research page");
			let text = response.body, title = url.hostname; const links: string[] = [];
			if (/html/i.test(type)) {
				const { document } = parseHTML(response.body);
				for (const element of document.querySelectorAll("script,style,noscript,iframe,object,embed,template,svg,form")) element.remove();
				title = (document.querySelector("title")?.textContent ?? title).slice(0, 500);
				for (const anchor of document.querySelectorAll("a[href]")) { try { links.push(researchUrl(new URL(anchor.getAttribute("href")!, url).href).href); } catch { /* invalid or private link */ } if (links.length >= 20) break; }
				text = document.body?.textContent ?? document.documentElement?.textContent ?? "";
			}
			text = truncateResearchText(text.replace(/\s+/g, " ").trim(), PAGE_CHARS);
			if (!text) throw new Error("Empty research page");
			return { url: url.href, title, text, links, fetched_at: new Date(clock()).toISOString(), retrieval: "page_fetch" };
		}
		throw new Error("Research redirect limit");
	};
}
