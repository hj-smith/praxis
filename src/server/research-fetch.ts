import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { parseHTML } from "linkedom";
import type { ResearchPage } from "../core/learning-card.ts";

export const RESEARCH_UA = "LearnHarnessResearch/1.0 (+https://github.com/amosblomqvist/learnharness)";
export const PAGE_BYTES = 256 * 1024;
export const PAGE_CHARS = 12000;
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
	if (!/^https?:$/.test(url.protocol) || url.href.split("/")[2]?.includes("@") || (url.port && !["80", "443"].includes(url.port)) ||
		/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/.test(host) || (isIP(host) && !publicAddress(host))) throw new Error("Blocked research URL");
	url.hash = ""; return url;
}
export interface WireResponse { status: number; headers: Record<string, string | undefined>; body: string }
export interface FetchNetwork {
	resolve: (host: string) => Promise<Array<{ address: string; family: number }>>;
	request: (url: URL, address: { address: string; family: number }, signal: AbortSignal, maxBytes: number) => Promise<WireResponse>;
}
const network: FetchNetwork = {
	resolve: host => lookup(host, { all: true, verbatim: true }),
	request: (url, address, signal, maxBytes) => new Promise((resolve, reject) => {
		const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
			signal, headers: { "User-Agent": RESEARCH_UA, Accept: "text/html,text/plain;q=0.9", "Accept-Encoding": "identity" },
			// Pin the validated DNS result while retaining the original Host and TLS SNI.
			lookup: (_host, options, callback) => {
				if (options.all) callback(null, [address]); else callback(null, address.address, address.family);
			},
		}, response => {
			const chunks: Buffer[] = []; let length = 0;
			response.on("error", reject);
			if (Number(response.headers["content-length"]) > maxBytes) { response.destroy(new Error("Research page too large")); return; }
			response.on("data", (chunk: Buffer) => { length += chunk.length; if (length > maxBytes) response.destroy(new Error("Research page too large")); else chunks.push(chunk); });
			response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: Object.fromEntries(Object.entries(response.headers).map(([key, value]) => [key, String(value ?? "")])), body: Buffer.concat(chunks).toString("utf8") }));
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
/** RFC-style groups, longest path rule, Allow wins ties. Unknown robots failures deny. */
export function robotsAllowed(body: string, pathname: string) {
	const normalize = (value: string) => value.replace(/[^\x21-\x7e]/gu, character => encodeURIComponent(character)).replace(/%[0-9a-f]{2}/gi, encoded => { const character = String.fromCharCode(Number.parseInt(encoded.slice(1), 16)); return /[a-z0-9._~-]/i.test(character) ? character : encoded.toUpperCase(); });
	pathname = normalize(pathname);
	const groups: Array<{ agents: string[]; rules: Array<{ allow: boolean; path: string }> }> = [];
	let group = { agents: [] as string[], rules: [] as Array<{ allow: boolean; path: string }> }, seenRule = false;
	for (const line of body.split(/\r?\n/)) {
		const match = line.replace(/#.*/, "").match(/^\s*([\w-]+)\s*:\s*(.*?)\s*$/); if (!match) continue;
		const key = match[1]!.toLowerCase(), value = match[2]!;
		if (key === "user-agent") { if (seenRule) { groups.push(group); group = { agents: [], rules: [] }; seenRule = false; } group.agents.push(value.toLowerCase()); }
		else if (["allow", "disallow"].includes(key) && group.agents.length) { seenRule = true; if (value) group.rules.push({ allow: key === "allow", path: normalize(value) }); }
	}
	groups.push(group);
	const specific = groups.filter(group => group.agents.some(agent => agent !== "*" && "learnharnessresearch".startsWith(agent)));
	const selected = specific.length ? specific : groups.filter(group => group.agents.includes("*"));
	const matching = selected.flatMap(group => group.rules).filter(rule => {
		const end = rule.path.endsWith("$"); const path = end ? rule.path.slice(0, -1) : rule.path;
		return new RegExp("^" + path.split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + (end ? "$" : "")).test(pathname);
	}).sort((a, b) => b.path.length - a.path.length || Number(b.allow) - Number(a.allow));
	return matching[0]?.allow ?? true;
}
/** New session per cluster: at most five robots requests, no third-party reader fallback. */
export function createResearchFetcher(wire: FetchNetwork = network, clock = Date.now) {
	let robotsRequests = 0;
	const robots = new Map<string, string>();
	async function get(url: URL, signal: AbortSignal, maxBytes = PAGE_BYTES) {
		const host = url.hostname.replace(/^\[|\]$/g, "");
		const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await aborted(wire.resolve(host), signal);
		if (!addresses.length || addresses.some(value => !publicAddress(value.address))) throw new Error("Blocked research address");
		const response = await aborted(wire.request(url, addresses[0]!, signal, maxBytes), signal);
		if (Buffer.byteLength(response.body) > maxBytes) throw new Error("Research page too large");
		return response;
	}
	async function permitted(url: URL, signal: AbortSignal) {
		if (!robots.has(url.origin)) {
			if (++robotsRequests > 5) throw new Error("Robots budget exceeded");
			const response = await get(researchUrl(`${url.origin}/robots.txt`), signal, 32768);
			if (response.status === 404 || response.status === 410) robots.set(url.origin, "");
			else if (response.status >= 200 && response.status < 300) robots.set(url.origin, response.body);
			else throw new Error("Robots unavailable");
		}
		if (!robotsAllowed(robots.get(url.origin)!, url.pathname + url.search)) throw new Error("Robots disallow research");
	}
	return async (value: string): Promise<ResearchPage> => {
		const signal = AbortSignal.timeout(10000); let url = researchUrl(value);
		for (let redirects = 0; redirects <= 3; redirects++) {
			await permitted(url, signal); const response = await get(url, signal);
			if ([301, 302, 303, 307, 308].includes(response.status)) { url = researchUrl(new URL(response.headers.location ?? "", url).href); continue; }
			if (response.status < 200 || response.status >= 300) throw new Error("Research HTTP failure");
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
			text = text.replace(/\s+/g, " ").trim().slice(0, PAGE_CHARS); if (!text) throw new Error("Empty research page");
			return { url: url.href, title, text, links, fetched_at: new Date(clock()).toISOString(), retrieval: "page_fetch" };
		}
		throw new Error("Research redirect limit");
	};
}
