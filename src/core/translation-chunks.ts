/** Partition without dropping characters or breaking fenced code / LaTeX spans.
 * A single long protected span stays intact, even when it exceeds the target. */
export function translationChunks(text: string, target = 3500): string[] {
	const protectedSpans = /(```[\s\S]*?```|~~~[\s\S]*?~~~|\$\$[\s\S]*?\$\$|\$(?:\\.|[^$\\\n])+\$)/g;
	const chunks: string[] = [];
	let current = "";
	const flush = () => { if (current) chunks.push(current); current = ""; };
	for (const piece of text.split(protectedSpans)) {
		if (!piece) continue;
		if (/^(?:```|~~~|\$)/.test(piece)) {
			if (current.length + piece.length > target) flush();
			current += piece;
			continue;
		}
		let rest = piece;
		while (rest) {
			if (current.length >= target) flush();
			const room = target - current.length;
			if (rest.length <= room) { current += rest; break; }
			const head = rest.slice(0, room);
			let cut = head.lastIndexOf("\n\n");
			if (cut >= room / 3) cut += 2;
			else { cut = head.lastIndexOf("\n"); if (cut >= room / 3) cut += 1; else cut = head.lastIndexOf(" ") + 1; }
			if (cut <= 0) cut = room;
			current += rest.slice(0, cut);
			rest = rest.slice(cut);
			flush();
		}
	}
	flush();
	return chunks;
}
