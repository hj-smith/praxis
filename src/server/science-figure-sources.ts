import { setTimeout as wait } from "node:timers/promises";
import { DOMParser } from "linkedom/worker";
import { Agent, fetch as undiciFetch, ProxyAgent } from "undici";

export interface ScienceFigure {
	id?: string;
	title: string;
	description: string;
	categories?: string[];
	thumbnailUrl: string;
	originalUrl: string;
	source: string;
	license: string;
	author: string;
	attributionUrl: string;
	width?: number;
	height?: number;
}

interface FigureResponse {
	json(): Promise<unknown>;
	text(): Promise<string>;
	arrayBuffer(): Promise<ArrayBuffer>;
	headers: { get(name: string): string | null };
}
interface FigureFetch {
	<T>(url: string, read: (response: FigureResponse) => Promise<T>): Promise<T>;
	signal?: AbortSignal;
}
type ReportFailure = (message: string) => void;

const COMMONS = "https://commons.wikimedia.org";
const EUROPE_PMC = "https://europepmc.org";
const PMC_REST = "https://www.ebi.ac.uk/europepmc/webservices/rest";
const PMC_CLOUD = "https://pmc-oa-opendata.s3.amazonaws.com";
const ARXIV = "https://arxiv.org";
const headers = { "User-Agent": "Praxis/0.7 (https://github.com/hj-smith/praxis)" };
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/svg+xml", "image/webp"]);
const directAgent = new Agent({ connect: { timeout: 30_000 }, allowH2: true });
let wikimediaProxy: { url: string; agent: ProxyAgent } | undefined;

interface SourceOptions {
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
	signal?: AbortSignal;
}

export function figureFetch({ fetchImpl, timeoutMs, signal }: SourceOptions = {}): FigureFetch {
	const proxyUrl = process.env.LH_WIKIMEDIA_PROXY_URL?.trim() ?? "http://127.0.0.1:1080";
	const fetchFigure: FigureFetch = async (url, read) => {
		const dispatch = async (agent?: ProxyAgent) => {
			const deadline = AbortSignal.timeout(timeoutMs ?? (agent ? 20_000 : 30_000));
			const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
			const response = await (fetchImpl
				? fetchImpl(url, { headers, signal: requestSignal })
				: undiciFetch(url, { headers, signal: requestSignal, dispatcher: agent ?? directAgent }));
			if (!response.ok) {
				await response.body?.cancel();
				throw new Error(new URL(url).hostname + new URL(url).pathname + " HTTP " + response.status);
			}
			return read(response);
		};

		const host = new URL(url).hostname;
		const isWikimedia = [".wikimedia.org", ".wikipedia.org"].some((suffix) => host.endsWith(suffix));
		if (!proxyUrl || !isWikimedia || fetchImpl) return dispatch();
		if (wikimediaProxy?.url !== proxyUrl) {
			wikimediaProxy = { url: proxyUrl, agent: new ProxyAgent({ uri: proxyUrl, connect: { timeout: 20_000 } }) };
		}
		try {
			return await dispatch(wikimediaProxy.agent);
		} catch (error) {
			signal?.throwIfAborted();
			// A dead local proxy is recoverable; an upstream HTTP response is authoritative.
			if (!(error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError"))) throw error;
			return dispatch();
		}
	};
	fetchFigure.signal = signal;
	return fetchFigure;
}

function parseXml(xml: string): Document {
	return new DOMParser().parseFromString(xml, "text/xml") as unknown as Document;
}

export function figurePlainText(raw: string): string {
	return raw.replace(/<[^>]*>/g, " ")
		.replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">").replace(/&#39;/g, "'").replace(/&nbsp;/g, " ")
		.replace(/\s+/g, " ").trim();
}

async function gather<T>(tasks: Promise<T[]>[], report: ReportFailure): Promise<T[]> {
	const settled = await Promise.allSettled(tasks);
	return settled.flatMap((result) => {
		if (result.status === "fulfilled") return result.value;
		const reason: unknown = result.reason;
		report(String(reason) + (reason instanceof Error && reason.cause ? " ← " + String(reason.cause) : ""));
		return [];
	});
}

interface WikimediaPage {
	pageid?: number;
	index?: number;
	title: string;
	imageinfo?: Array<{
		url: string;
		thumburl?: string;
		descriptionurl: string;
		mime: string;
		width?: number;
		height?: number;
		extmetadata?: Record<string, { value: string }>;
	}>;
}
interface WikiMedia {
	type: string;
	title: string;
	showInGallery?: boolean;
	caption?: { text?: string };
}

async function wikiPages(host: string, params: Record<string, string>, request: FigureFetch) {
	const url = host + "/w/api.php?" + new URLSearchParams({ action: "query", format: "json", formatversion: "2", ...params });
	const data = await request(url, async (res) => await res.json() as {
		query?: { pages?: WikimediaPage[] | Record<string, WikimediaPage> };
		error?: { code: string; info: string };
	});
	if (data.error) throw new Error(host + " " + data.error.code + ": " + data.error.info);
	return Object.values(data.query?.pages ?? []).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
}

const wikiImageFields = {
	prop: "imageinfo",
	iiprop: "url|mime|size|extmetadata",
	iiurlwidth: "960",
	iiextmetadatafilter: "ObjectName|ImageDescription|Categories|Artist|LicenseShortName|NonFree",
};

function wikiFileName(title: string): string {
	return title.slice(title.indexOf(":") + 1).replace(/_/g, " ");
}

function wikiImage(page: WikimediaPage, source: string): ScienceFigure | undefined {
	const info = page.imageinfo?.[0];
	const metadata = info?.extmetadata ?? {};
	const value = (key: string) => figurePlainText(metadata[key]?.value ?? "");
	const license = value("LicenseShortName");
	if (!info?.url || !IMAGE_TYPES.has(info.mime) || !license || value("NonFree")) return;
	const title = value("ObjectName").replace(/^File:/i, "").replace(/\.[^.]{2,5}$/, "") ||
		wikiFileName(page.title).replace(/\.[^.]{2,5}$/, "");
	return {
		id: source === "Wikimedia Commons" && page.pageid ? "wiki_" + page.pageid : undefined,
		title, description: value("ImageDescription"),
		categories: value("Categories").split("|").filter(Boolean).slice(0, 8),
		thumbnailUrl: info.thumburl || info.url,
		originalUrl: info.url.split("?")[0]!,
		source, license, author: value("Artist"),
		attributionUrl: info.descriptionurl,
		width: info.width, height: info.height,
	};
}

async function searchCommons(query: string, request: FigureFetch): Promise<ScienceFigure[]> {
	const pages = await wikiPages(COMMONS, {
		generator: "search", gsrsearch: query, gsrnamespace: "6", gsrlimit: "10", ...wikiImageFields,
	}, request);
	return pages.flatMap((page) => wikiImage(page, "Wikimedia Commons") ?? []);
}

async function searchWikipedia(query: string, request: FigureFetch, report: ReportFailure): Promise<ScienceFigure[]> {
	return gather(["en", "zh"].map(async (language) => {
		const host = "https://" + language + ".wikipedia.org";
		const articles = await wikiPages(host, {
			generator: "search", gsrsearch: query, gsrnamespace: "0", gsrlimit: "2", prop: "info",
		}, request);
		const media = await gather(articles.map(async (article) => {
			const articlePath = encodeURIComponent(article.title.replace(/ /g, "_"));
			const url = host + "/api/rest_v1/page/media-list/" + articlePath;
			const data = await request(url, async (res) => await res.json() as { items: WikiMedia[] });
			return data.items.filter((item) => item.type === "image" && item.showInGallery && item.caption?.text)
				.slice(0, 8).map((item) => ({ item, article }));
		}), report);
		if (!media.length) return [];
		const titles = [...new Set(media.map(({ item }) => item.title))];
		const files = await wikiPages(host, { titles: titles.join("|"), ...wikiImageFields }, request);
		const byName = new Map(files.map((file) => [wikiFileName(file.title), file]));
		return media.flatMap(({ item, article }) => {
			const file = byName.get(wikiFileName(item.title));
			const image = file && wikiImage(file, language === "zh" ? "维基百科（中文）" : "维基百科（英文）");
			if (!image) return [];
			return {
				...image,
				title: article.title + " · " + image.title,
				description: figurePlainText(item.caption?.text ?? ""),
			};
		});
	}), report);
}

const captionStopWords = new Set(["a", "an", "and", "for", "from", "in", "of", "on", "the", "to"]);
export function captionWords(text: string): string[] {
	return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word.length > 1 && !captionStopWords.has(word));
}

function captionScore(caption: string, query: string): number {
	const words = new Set(captionWords(caption));
	return captionWords(query).filter((word) => words.has(word)).length;
}

function creativeCommonsLicense(text: string): string {
	const match = text.match(/creativecommons\.org\/(licenses|publicdomain)\/(by(?:-nc)?(?:-sa|-nd)?|zero|mark)\/([\d.]+)/i);
	if (!match) return "";
	const [, group, code, version] = match;
	if (group === "publicdomain") return code === "zero" ? "CC0 " + version : "Public Domain Mark " + version;
	return "CC " + code!.toUpperCase() + " " + version;
}

function jatsLicense(permissions: Element): string {
	const license = permissions.querySelector("license");
	if (!license) return "";
	const evidence = [license.getAttribute("xlink:href"), license.textContent, ...Array.from(license.querySelectorAll("ext-link")).map((link) => link.getAttribute("xlink:href"))];
	return creativeCommonsLicense(evidence.join(" "));
}

async function pmcAssets(pmcid: string, request: FigureFetch): Promise<Map<string, string>> {
	// The current PMC Cloud Service publishes individual OA graphics under versioned object keys.
	const data = await request(PMC_CLOUD + "/?" + new URLSearchParams({ "list-type": "2", prefix: pmcid + "." }), (res) => res.text());
	const paths = Array.from(parseXml(data).querySelectorAll("Contents > Key"), (key) => key.textContent ?? "");
	const versions = paths.map((key) => Number(key.split("/")[0]?.split(".")[1] ?? 0));
	const latest = Math.max(...versions);
	return new Map(paths.filter((_, index) => versions[index] === latest)
		.map((key) => [key.split("/").pop()!, PMC_CLOUD + "/" + key.split("/").map(encodeURIComponent).join("/")]));
}

async function searchEuropePmc(query: string, request: FigureFetch, report: ReportFailure): Promise<ScienceFigure[]> {
	const phrase = query.replace(/["\\]/g, " ").trim();
	const url = PMC_REST + "/search?query=" + encodeURIComponent('CAPTION:"' + phrase + '" AND OPEN_ACCESS:y') +
		"&format=json&pageSize=5";
	const data = await request(url, async (res) => await res.json() as {
		resultList: { result: Array<{ pmcid?: string; title: string; authorString?: string }> };
	});
	const articles = data.resultList.result.flatMap((article) =>
		article.pmcid && /^PMC\d+$/.test(article.pmcid) ? [{ ...article, pmcid: article.pmcid }] : []);
	const candidates = await gather(articles.map(async ({ pmcid, title, authorString }) => {
		const assets = await pmcAssets(pmcid, request);
		const jats = [...assets].find(([name]) => name.startsWith(pmcid + ".") && name.endsWith(".xml"))?.[1];
		if (!jats) return [];
		const xml = await request(jats, (res) => res.text());
		const doc = parseXml(xml);
		const permissions = doc.querySelector("article-meta > permissions");
		const license = permissions && jatsLicense(permissions);
		if (!license) return [];
		const figures = Array.from(doc.querySelectorAll("fig")).flatMap((fig) => {
			const caption = fig.querySelector(":scope > caption")?.textContent;
			const href = fig.querySelector(":scope > graphic, :scope > alternatives > graphic")?.getAttribute("xlink:href");
			if (!caption || !href || !/^[\w.-]+$/.test(href) || !captionScore(caption, query)) return [];
			const ownPermissions = fig.querySelector(":scope > permissions");
			const figureLicense = ownPermissions ? jatsLicense(ownPermissions) : license;
			return figureLicense ? [{ fig, description: figurePlainText(caption), href, figureLicense }] : [];
		});
		if (!figures.length) return [];
		return figures.flatMap(({ fig, description, href, figureLicense }) => {
			const fileName = /\.(?:jpg|jpeg|png|webp|svg)$/i.test(href) ? href : href + ".jpg";
			const imageUrl = assets.get(fileName);
			if (!imageUrl) return [];
			const label = figurePlainText(fig.querySelector(":scope > label")?.textContent ?? "");
			const figureId = fig.getAttribute("id");
			return [{
				title: [label, figurePlainText(title)].filter(Boolean).join(" · "),
				description, thumbnailUrl: imageUrl, originalUrl: imageUrl,
				source: "Europe PMC", license: figureLicense, author: authorString ?? "",
				attributionUrl: EUROPE_PMC + "/articles/" + pmcid + (figureId ? "/figure/" + encodeURIComponent(figureId) + "/" : ""),
			} satisfies ScienceFigure];
		});
	}), report);
	return candidates.sort((a, b) => captionScore(b.description, query) - captionScore(a.description, query)).slice(0, 6);
}

let arxivApiJob: Promise<void> = Promise.resolve();
let arxivNextStart = 0;
function arxivApi(url: string, request: FigureFetch): Promise<string> {
	const job = arxivApiJob.then(async () => {
		await wait(Math.max(0, arxivNextStart - Date.now()), undefined, { signal: request.signal });
		request.signal?.throwIfAborted();
		arxivNextStart = Date.now() + 3_000;
		return request(url, (res) => res.text());
	});
	arxivApiJob = job.then(() => undefined, () => undefined);
	return job;
}

async function searchArxiv(query: string, request: FigureFetch, report: ReportFailure): Promise<ScienceFigure[]> {
	const phrase = query.replace(/["\\]/g, " ").trim();
	const atom = await arxivApi("https://export.arxiv.org/api/query?" + new URLSearchParams({
		search_query: 'all:"' + phrase + '"', max_results: "2", sortBy: "relevance",
	}), request);
	const entries = Array.from(parseXml(atom).querySelectorAll("entry"));
	return gather(entries.map(async (entry) => {
		const id = entry.querySelector("id")?.textContent?.split("/abs/")[1];
		if (!id || !/^(?:[a-z.-]+\/)?\d[\d.]*v\d+$/i.test(id)) return [];
		const articleUrl = ARXIV + "/html/" + id;
		let html: string;
		try {
			html = await request(articleUrl, (res) => res.text());
		} catch (error) {
			if (String(error).endsWith(" HTTP 404")) return [];
			throw error;
		}
		const doc = new DOMParser().parseFromString(html, "text/html") as unknown as Document;
		const images = Array.from(doc.querySelectorAll("figure")).flatMap((fig) => {
			const caption = fig.querySelector(":scope > figcaption")?.textContent;
			const image = fig.querySelector("img[src]");
			const src = image?.getAttribute("src");
			if (!caption || !src || !captionScore(caption, query)) return [];
			const url = new URL(src, articleUrl);
			// HTML conversion emits paths relative to /html/ and stores each image under the article ID.
			if (url.origin !== ARXIV || !url.pathname.startsWith("/html/" + id + "/")) return [];
			return [{ fig, description: figurePlainText(caption), originalUrl: url.href,
				width: Number(image?.getAttribute("width")) || undefined, height: Number(image?.getAttribute("height")) || undefined }];
		});
		if (!images.length) return [];
		const oai = await arxivApi("https://oaipmh.arxiv.org/oai?" + new URLSearchParams({
			verb: "GetRecord", identifier: "oai:arXiv.org:" + id.replace(/v\d+$/, ""), metadataPrefix: "arXiv",
		}), request);
		const metadata = parseXml(oai);
		const license = creativeCommonsLicense(metadata.querySelector("license")?.textContent ?? "");
		if (!license) return [];
		return images.sort((a, b) => captionScore(b.description, query) - captionScore(a.description, query)).slice(0, 6)
			.map(({ fig, ...image }) => ({
				...image,
				title: figurePlainText(entry.querySelector("title")?.textContent ?? ""),
				thumbnailUrl: image.originalUrl,
				source: "arXiv", license,
				author: Array.from(entry.querySelectorAll("author > name"), (author) => author.textContent).join(", "),
				attributionUrl: articleUrl + (fig.id ? "#" + encodeURIComponent(fig.id) : ""),
			}));
	}), report);
}

const scienceSources = [
	{ name: "Wikipedia", search: searchWikipedia },
	{ name: "Europe PMC", search: searchEuropePmc },
	{ name: "arXiv", search: searchArxiv },
	{ name: "Wikimedia Commons", search: searchCommons },
];

export async function collectScienceFigures(queries: string[], request: FigureFetch, failures: string[], chineseQuery?: string) {
	const groups = await Promise.all(scienceSources.map(async ({ name, search }) => {
		const report = (message: string) => failures.push(name + ": " + message);
		const sourceQueries = name === "Wikipedia" && chineseQuery ? [...queries, chineseQuery] : queries;
		const results = await gather(sourceQueries.map((query) => search(query, request, report)), report);
		return [...new Map(results.map((figure) => [figure.originalUrl, figure])).values()]
			.slice(0, name === "Wikimedia Commons" ? 4 : 6);
	}));
	const unique = new Map<string, ScienceFigure>();
	// Round-robin keeps a prolific source from consuming all 16 candidate slots.
	for (let rank = 0; rank < 6; rank += 1) {
		for (const group of groups) {
			const figure = group[rank];
			if (figure && !unique.has(figure.originalUrl)) unique.set(figure.originalUrl, figure);
		}
	}
	return [...unique.values()].slice(0, 16);
}
