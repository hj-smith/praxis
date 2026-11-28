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
	const isHeading = (line: string) => /^#{1,6}\s/.test(line);
	for (const line of lines.slice(1)) {
		// Headings never merge with body text; a title printed over two lines becomes one heading.
		if (isHeading(line) || isHeading(current)) {
			if (isHeading(line) && isHeading(current)) current += " " + line.replace(/^#{1,6}\s+/, "");
			else { paragraphs.push(current); current = line; }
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
