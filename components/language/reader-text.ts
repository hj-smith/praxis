/**
 * Paragraphs for the bilingual reader (ZX-07). Markdown sources keep their
 * blank-line paragraphs. PDF text arrives one printed line per block, so it
 * is reflowed first: a line joins the paragraph before it unless that
 * paragraph ended a sentence on a short line (the last line of a printed
 * paragraph), or ended on a short line without punctuation and the next line
 * starts a new capitalised one (titles, authors, addresses). A word broken
 * across lines is mended: a line-end hyphen before a lower-case continuation,
 * or a next line that starts with an ending that is never a word (BROKEN_TAIL).
 */
const MAX_PARAGRAPH = 1500;
/** Word endings that never stand alone: a line starting with one continues the word before it, even
 *  when the PDF lost the hyphen ("ring open" / "ing", "transforma" / "tion"). */
const BROKEN_TAIL = /^(?:ing|ings|tion|tions|sion|sions|ment|ments|ness|ity|ities|ous|ive|ives|able|ably|ible|ated|ating|ation|ations|ence|ences|ance|ances|ization|izations|zation|zations|ized|izing|ical|ically|ial|ular|eous|ious|ient|ients|ism|isms)(?=$|[\s.,;:)\]])/;

function splitLong(block: string): string[] {
	if (block.length <= MAX_PARAGRAPH) return [block];
	const parts: string[] = []; let current = "";
	for (const sentence of block.split(/(?<=[.!?。！？])\s+/u)) {
		if (current && current.length + sentence.length > 900) { parts.push(current); current = ""; }
		current += (current ? " " : "") + sentence;
	}
	if (current) parts.push(current);
	return parts;
}

const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const METADATA_HEADING_RE = /\b(?:DOI\s*:|ISSN\b|Edition\s*:|Volume\b|Vol\.|pp\.|https?:\/\/)/i;
const AUTHOR_HEADING_RE = /[*†‡§]\s*$|^(?:[A-Z]\.\s*){1,3}[A-Z][a-z]+/;

function headingBody(line: string): string {
	return line.replace(/^#{1,6}\s+/, "").trim();
}

/** True when a PDF extractor mistakenly marked a drop-cap opening sentence as a heading. */
function isBrokenSentenceHeading(current: string, nextLine: string): boolean {
	const body = headingBody(current);
	if (!body || /[.!?。！？:：]["”’)\]]?$/u.test(body)) return false;
	if (METADATA_HEADING_RE.test(body) || AUTHOR_HEADING_RE.test(body)) return false;
	// Next body line continues mid-sentence with a lowercase letter (e.g. "... have become" + "more common ...").
	return /^\p{Ll}/u.test(nextLine);
}

/** True when two adjacent heading lines are a single wrapped title rather than DOI/title/author. */
function shouldMergeHeadings(current: string, nextLine: string): boolean {
	const a = headingBody(current);
	const b = headingBody(nextLine);
	if (!a || !b) return false;
	if (METADATA_HEADING_RE.test(a) || METADATA_HEADING_RE.test(b)) return false;
	if (AUTHOR_HEADING_RE.test(a) || AUTHOR_HEADING_RE.test(b)) return false;
	if (/[.!?。！？]$/.test(a)) return false;
	return true;
}

export function reflowPdfLines(text: string): string[] {
	// A bare page number is dropped (it would glue onto a title); other lines without letters —
	// table rows, publication codes, equations — are content and stay.
	const lines = text.split(/\n/).map((line) => line.trim()).filter((line) => line && !/^\d{1,4}$/.test(line));
	if (lines.length === 0) return [];
	const sorted = lines.map((line) => line.length).sort((a, b) => a - b);
	const full = sorted[Math.floor(sorted.length * 0.8)]!;
	const short = (line: string) => line.length < full * 0.75;
	const paragraphs: string[] = [];
	let current = lines[0]!;
	let last = lines[0]!;
	const isHeading = (line: string) => HEADING_RE.test(line);
	for (const line of lines.slice(1)) {
		// Drop-cap opening lines in journal PDFs are sometimes emitted as "# Mechanistic studies ... have become"
		// followed by lowercase "more common ...". Demote the false heading back into the prose paragraph.
		if (isHeading(current) && !isHeading(line) && isBrokenSentenceHeading(current, line)) {
			const plain = headingBody(current);
			if (/[A-Za-z]-$/.test(plain) && /^\p{Ll}/u.test(line)) {
				current = plain.slice(0, -1) + line;
			} else if (/[a-z]$/.test(plain) && BROKEN_TAIL.test(line)) {
				current = plain + line;
			} else {
				current = plain + " " + line;
			}
			last = line;
			continue;
		}
		// Headings never merge with body text; a title printed over two lines becomes one heading,
		// while journal DOI headers and author lines stay distinct blocks.
		if (isHeading(line) || isHeading(current)) {
			if (isHeading(line) && isHeading(current) && shouldMergeHeadings(current, line)) {
				current += " " + headingBody(line);
			} else {
				paragraphs.push(current);
				current = line;
			}
			last = line;
			continue;
		}
		const endsSentence = /[.!?。！？:：]["”’)\]]?$/u.test(last);
		const newCapital = /^[\p{Lu}\d"“(\[]/u.test(line);
		if (short(last) && (endsSentence || newCapital)) {
			paragraphs.push(current);
			current = line;
		} else if (/[A-Za-z]-$/.test(current) && /^\p{Ll}/u.test(line)) {
			current = current.slice(0, -1) + line;
		} else if (/[a-z]$/.test(current) && BROKEN_TAIL.test(line)) {
			current += line;
		} else {
			current += (/[一-鿿]$/u.test(current) && /^[一-鿿]/u.test(line) ? "" : " ") + line;
		}
		last = line;
	}
	paragraphs.push(current);
	return paragraphs.flatMap(splitLong);
}

export function readerParagraphs(markdown: string, kind?: string): string[] {
	const blocks = kind === "pdf" ? reflowPdfLines(markdown) : markdown.split(/\n\s*\n/).map((b) => b.trim()).flatMap(splitLong);
	return blocks.filter((block) => block && !/^\d{1,4}$/.test(block));
}
