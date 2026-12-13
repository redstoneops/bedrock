// Build the patch and its counts from the same hunks. The old LCS matrix
// allocated one entry per pair of lines even for a single changed row.
import { FILE_HEADERS_ONLY, formatPatch, type StructuredPatch, structuredPatch } from "diff";

// Keep every FileSnapshot comparison exact (up to 1,500 line keys per side).
const MAX_EDIT_LENGTH = 3000;

function fullReplacement(oldName: string, newName: string, before: string, after: string): StructuredPatch {
	// Two one-sided patches need no search and preserve final-newline markers.
	const removed = structuredPatch(oldName, newName, before, "");
	const added = structuredPatch(oldName, newName, "", after);
	const minus = removed.hunks[0],
		plus = added.hunks[0];
	if (!minus) return added;
	if (!plus) return removed;
	return {
		...removed,
		hunks: [
			{
				oldStart: 1,
				oldLines: minus.oldLines,
				newStart: 1,
				newLines: plus.newLines,
				lines: minus.lines.concat(plus.lines),
			},
		],
	};
}

function changeSummary(before: string, after: string, oldLabel: string, newLabel: string, context = 3) {
	const oldName = `a/${oldLabel}`;
	const newName = `b/${newLabel}`;
	const minimal = structuredPatch(oldName, newName, before, after, undefined, undefined, {
		context,
		maxEditLength: before && after ? MAX_EDIT_LENGTH : Number.MAX_SAFE_INTEGER,
	});
	const patch = minimal ?? fullReplacement(oldName, newName, before, after);
	let additions = 0;
	let deletions = 0;
	for (const hunk of patch.hunks) {
		for (const row of hunk.lines) {
			if (row.startsWith("+")) additions++;
			else if (row.startsWith("-")) deletions++;
		}
	}
	const diff = patch.hunks.length ? formatPatch(patch, FILE_HEADERS_ONLY) : "";
	return { diff, additions, deletions, fullReplacement: !minimal };
}

export function unifiedDiff(oldText: string, newText: string, oldLabel: string, newLabel: string, context = 3): string {
	return changeSummary(oldText, newText, oldLabel, newLabel, context).diff;
}

export function diffStat(oldText: string, newText: string): { additions: number; deletions: number } {
	const { additions, deletions } = changeSummary(oldText, newText, "a", "b", 0);
	return { additions, deletions };
}

export function reviewChange(path: string, before: string, after: string) {
	const { diff, additions, deletions, fullReplacement } = changeSummary(before, after, path, path);
	const note = fullReplacement ? "Full replacement shown after reaching the diff search limit.\n" : "";
	return { preview: `${note}${diff}`, additions, deletions };
}
