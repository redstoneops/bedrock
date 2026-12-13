// The match count, context lines and output bytes have independent limits.
// Context never spends a match, and a truncated window keeps its matched column.
export interface SearchLine {
	file: string;
	number: number;
	text: string;
	/** Zero-based character offset. Absent for context. */
	column?: number;
}

function preview(row: SearchLine): string {
	const sep = row.column === undefined ? "-" : ":";
	const start = Math.max(0, Math.min(row.text.length - 800, (row.column ?? 0) - 200));
	const end = Math.min(row.text.length, start + 800);
	const from = start > 0 && /[\uDC00-\uDFFF]/.test(row.text[start] ?? "") ? start - 1 : start;
	const to = /[\uD800-\uDBFF]/.test(row.text[end - 1] ?? "") ? end + 1 : end;
	const text = (from ? "…" : "") + row.text.slice(from, to) + (to < row.text.length ? "…" : "");
	return `${row.file}${sep}${row.number}${sep}${text}`;
}

export function grepResults(limit: number, context: number, filesOnly: boolean) {
	const lines: string[] = [];
	const leading: SearchLine[] = [];
	let matched = 0;
	let lastFile = "";
	let lastLine = 0;
	let bytes = 0;
	let clipped = false;
	let more = false;

	function append(row: SearchLine, reserve = 0) {
		const line = filesOnly ? row.file : preview(row);
		if (lines.length >= (reserve ? 396 : 397) || bytes + Buffer.byteLength(line) + 1 + reserve > 39_600) {
			if (reserve) {
				more = true;
				return true;
			}
			more = true;
			return false;
		}
		bytes += Buffer.byteLength(line) + 1;
		lines.push(line);
		if (!filesOnly && row.text.length > 800) clipped = true;
		return true;
	}

	return {
		add(row: SearchLine): boolean {
			if (row.column === undefined) {
				if (filesOnly) return true;
				if (lastFile === row.file && row.number <= lastLine + context) return append(row);
				leading.push(row);
				if (leading.length > context) leading.shift();
				return true;
			}
			if (filesOnly && row.file === lastFile) return true;
			if (matched >= limit) {
				more = true;
				return false;
			}
			const reserve = leading.length > 0 ? Buffer.byteLength(preview(row)) + 1 : 0;
			for (const line of leading) {
				if (line.file === row.file && row.number - line.number <= context) append(line, reserve);
			}
			leading.length = 0;
			if (!append(row)) return false;
			matched++;
			lastFile = row.file;
			lastLine = row.number;
			return true;
		},
		finish(skipped: number) {
			if (more) lines.push("... more matches or context omitted. Narrow the path or pattern.");
			if (clipped) lines.push("Long lines show a window around the first match. Use read for the full line.");
			if (skipped) lines.push(`Incomplete scan. Could not search ${skipped} entries.`);
			return {
				output: lines.join("\n") || "no matches",
				matches: matched,
				truncated: more || clipped || skipped > 0,
			};
		},
	};
}
