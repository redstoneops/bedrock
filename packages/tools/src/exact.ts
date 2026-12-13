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
		throw new Error(`${label}: old text not found${where}. Re-read the file and copy exact whitespace.`);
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
