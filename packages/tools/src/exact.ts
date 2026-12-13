// Numbered read output is for navigation only. Hints may show source text but
// never change which literal matches. Inspired by oh-my-pi edit/magic-tools.ts (MIT).
function mismatchHint(source: string, old: string): string {
	const unnumbered = old.replace(/^\d+:/gm, "");
	if (unnumbered && unnumbered !== old && source.includes(unnumbered)) {
		return "Remove the line-number prefixes from read output.";
	}
	const sample = old.trimStart().slice(0, 120).split("\n", 1)[0];
	// Look for a common prefix. It is a navigation hint, never a replacement.
	let low = 0;
	let high = sample.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (source.includes(sample.slice(0, mid))) low = mid;
		else high = mid - 1;
	}
	if (low < Math.max(4, Math.ceil(sample.length / 3))) return "Re-read the file and copy exact whitespace.";
	const position = source.indexOf(sample.slice(0, low));
	let row = 1;
	let start = 0;
	for (let i = 0; i < position; i++) {
		if (source.charCodeAt(i) === 10) {
			row++;
			start = i + 1;
		}
	}
	const from = Math.max(start, position - 24);
	const excerpt = source.slice(from, from + 160).split("\n", 1)[0];
	return `Shared prefix on line ${row}: ${JSON.stringify(excerpt)}. Copy exact text.`;
}

/** Find a unique match starting on the given original line, or anywhere when omitted. */
export function exactStart(source: string, old: string, label: string, line?: number): number {
	let from = 0;
	let end = source.length;
	if (line !== undefined) {
		if (!Number.isSafeInteger(line) || line < 1) throw new Error(`${label}: line must be a positive integer.`);
		for (let row = 1; row < line; row++) {
			const next = source.indexOf("\n", from);
			if (next === -1) throw new Error(`${label}: line ${line} is past the end of the file.`);
			from = next + 1;
		}
		const next = source.indexOf("\n", from);
		if (next !== -1) end = next;
	}
	const first = source.indexOf(old, from);
	if (first < 0 || first > end) {
		const where = line === undefined ? "" : ` on line ${line}`;
		throw new Error(`${label}: old text not found${where}. ${mismatchHint(source, old)}`);
	}
	const second = source.indexOf(old, first + 1);
	if (second < 0 || second > end) return first;
	if (line !== undefined) {
		throw new Error(`${label}: ambiguous old text on line ${line}. Include surrounding text.`);
	}
	// Stop at six matches even in repetitive files. Match starts may overlap.
	const rows: number[] = [];
	let row = 1;
	let next = source.indexOf("\n");
	let offset = first;
	while (offset >= 0 && rows.length < 6) {
		while (next !== -1 && next < offset) {
			row++;
			next = source.indexOf("\n", next + 1);
		}
		rows.push(row);
		offset = source.indexOf(old, offset + 1);
	}
	throw new Error(
		`${label}: ambiguous old text at lines ${rows.join(", ")}${offset >= 0 ? ", …" : ""}. Set line to the intended start or include surrounding text.`,
	);
}

/**
 * Apply sorted, disjoint LF-view offsets without rewriting the surrounding bytes.
 * Concept from OpenCode's tool/plugin/edit.ts (MIT). Walk CRLFs once instead of
 * storing an offset per newline and retain each replaced line's own ending.
 */
export function applyTextSpans(source: string, spans: { start: number; end: number; replacement: string }[]): string {
	let extra = 0;
	let crlf = source.indexOf("\r\n");
	const rawOffset = (index: number) => {
		while (crlf >= 0 && crlf < index + extra) {
			extra++;
			crlf = source.indexOf("\r\n", crlf + 2);
		}
		return index + extra;
	};

	const chunks: string[] = [];
	let cursor = 0;
	for (const span of spans) {
		const start = rawOffset(span.start);
		const end = rawOffset(span.end);
		let search = start;
		let local = "\n";
		const adapted = span.replacement.replaceAll("\n", () => {
			if (search < end) {
				const next = source.indexOf("\n", search);
				// A new break borrows the current line ending, or the previous one at EOF.
				const reference = next === -1 ? source.lastIndexOf("\n", search - 1) : next;
				local = source[reference - 1] === "\r" ? "\r\n" : "\n";
				search = next < 0 ? end : next + 1;
			}
			return local;
		});
		chunks.push(source.slice(cursor, start), adapted);
		cursor = end;
	}
	chunks.push(source.slice(cursor));
	return chunks.join("");
}
