// Find useful rows in public command output. These indices are display hints only.
// A failure or success must always come from the process result.
const diagnostic =
	/(?:^|\s)(?:[\w.]*Error(?:\s*\[[^\]]+\])?\s*:|error(?:\[\w+\]| TS\d+)?:|panic:|fatal:|[\w.]*Exception:)/i;
const failure = /^\s*(?:[✗✖×]|FAIL(?:ED)?\b|not ok\b|--- FAIL:|npm (?:ERR!|error)\b|thread .* panicked at)/i;
const detail = /^\s*(?:actual|expected|received|left|right)\s*[:=]\s*\S/i;
const comparison = /\s(?:!==?|===?)\s|^\s*E\s+assert\b/;

/** Up to three source indices in their original order. Unknown formats use the caller's normal tail. */
export function failureRows(lines: readonly string[]): number[] {
	let main = lines.findIndex((row) => diagnostic.test(row));
	if (main < 0) main = lines.findIndex((row) => failure.test(row));
	if (main < 0) main = lines.findIndex((row) => comparison.test(row));
	if (main < 0) return [];
	// Do not pair an error with values belonging to a subsequent test.
	const after: string[] = [];
	for (let i = main + 1; i < Math.min(main + 33, lines.length); i++) {
		const row = lines[i];
		if (diagnostic.test(row) || failure.test(row)) break;
		after.push(row);
	}
	const find = (test: RegExp) => after.findIndex((row) => test.test(row));
	const fields: number[] = [];
	for (let i = 0; i < after.length && fields.length < 2; i++) if (detail.test(after[i])) fields.push(i);
	if (fields.length < 2) {
		const added = find(/^\s*\+\s+(?!actual\b)\S/i);
		const removed = find(/^\s*-\s+(?!expected\b)\S/i);
		if (added !== -1 && removed !== -1) fields.splice(0, fields.length, added, removed);
	}
	if (fields.length < 2) {
		const pair = find(comparison);
		if (pair !== -1) fields.push(pair);
	}
	const picked = new Set([main, ...fields.map((i) => main + i + 1)]);
	const location = find(/^\s*(?:at\s+(?!.*node:internal)|--> |File "|[\w./-]+:\d+)/);
	if (picked.size < 3 && location !== -1) picked.add(main + 1 + location);
	if (picked.size < 3) {
		const context = lines.slice(Math.max(0, main - 6), main);
		const where = context.findLastIndex((row) => /^\s*(?:File "|[\w./-]+:\d+|E\s+assert\b)/.test(row));
		if (where !== -1) picked.add(main - context.length + where);
	}
	return [...picked].sort((a, b) => a - b);
}
