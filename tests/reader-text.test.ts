import assert from "node:assert/strict";
import { it } from "node:test";
import { readerParagraphs } from "../components/language/reader-text.ts";

// The shape of the polymer paper the ZX-07 check opened: one printed line per block.
const page = [
	"An Overview of the Polymerization of",
	"Cyclosiloxanes",
	"J. E. McGRATH, J. S. RIFFLE, A. K. BANTHIA, I. YILGOR, and",
	"G. L. WILKES",
	"Virginia Polytechnic Institute and State University, Department of Chemistry and",
	"Laboratory, Blacksburg, VA 24061",
	"A review of the polymerization of cycloorgano-",
	"siloxanes is provided. Cycloorganosiloxanes such as octamethylcyclotetrasiloxane",
	"can be polymerized by either anionic or cationic catalysts to produce high",
	"molecular weight linear polymers or oligomers of controlled molecular weight.",
	"The equilibrium nature of these reactions is discussed in terms of the ring-chain",
	"distribution and the role of the catalyst.",
	"These monomers yield high molecular weight polyorganosiloxane polymers. The ring open",
	"ing reaction can be initiated through the use of suitable basic or acidic",
	"catalysts. The transforma",
	"tion of the cyclosiloxanes into linear chains is an equilibrium process.",
	"3",
].join("\n\n");

it("PDF lines are reflowed into paragraphs; broken words are mended", () => {
	const paragraphs = readerParagraphs(page, "pdf");
	assert.ok(paragraphs.includes("A review of the polymerization of cycloorganosiloxanes is provided. Cycloorganosiloxanes such as octamethylcyclotetrasiloxane can be polymerized by either anionic or cationic catalysts to produce high molecular weight linear polymers or oligomers of controlled molecular weight. The equilibrium nature of these reactions is discussed in terms of the ring-chain distribution and the role of the catalyst."), paragraphs.join("\n---\n"));
	assert.ok(paragraphs.some((p) => p.endsWith("Department of Chemistry and Laboratory, Blacksburg, VA 24061")), "an affiliation and its address read as one block, apart from the abstract");
	assert.ok(!paragraphs.includes("3"), "a bare page number is dropped");
	const mended = paragraphs.find((p) => p.startsWith("These monomers"))!;
	assert.match(mended, /The ring opening reaction can be initiated/);
	assert.match(mended, /The transformation of the cyclosiloxanes/);
	assert.match(mended, /through the use of suitable basic or acidic catalysts\./, "ordinary words across a line break keep their space");
	assert.ok(paragraphs.length <= 8, `${paragraphs.length} blocks`);
});

it("markdown sources keep their own paragraphs", () => {
	assert.deepEqual(readerParagraphs("# Title\n\nFirst line\nsame paragraph.\n\nSecond.", "text"), ["# Title", "First line\nsame paragraph.", "Second."]);
});

it("a page number never glues onto the title, and a two-line title is one heading", () => {
	const paragraphs = readerParagraphs(["13", "### An Overview of the Polymerization of", "## Cyclosiloxanes", "J. E. McGRATH and G. L. WILKES", "Virginia Polytechnic Institute"].join("\n\n"), "pdf");
	assert.equal(paragraphs[0], "### An Overview of the Polymerization of Cyclosiloxanes");
	assert.ok(paragraphs[1]!.startsWith("J. E. McGRATH"));
	assert.ok(!paragraphs.some((p) => /^13\b/.test(p)));
});

it("number-only content lines (publication codes, table rows) are kept; only bare page numbers go", () => {
	const paragraphs = readerParagraphs(["Molecular weight is controlled by disiloxane end groups.", "0097-6156/83/0212-0145$08.00/0", "12.5 13.2 14.1", "7"].join("\n\n"), "pdf");
	const text = paragraphs.join("\n");
	assert.match(text, /0097-6156\/83\/0212-0145\$08\.00\/0/);
	assert.match(text, /12\.5 13\.2 14\.1/);
	assert.doesNotMatch(text, /(^|\s)7$/);
});
