import { applyPatch } from "diff";
import { describe, expect, it } from "vitest";
import { diffStat, unifiedDiff } from "../src/index.ts";

describe("review patches", () => {
	it.each([
		["--- old\n", "+++ new\n", 1, 1],
		["a\nb\n", "a\nb", 1, 1],
		["", "line\n", 1, 0],
		["line\n", "", 0, 1],
		["hello\n", "hello\n", 0, 0],
	])("counts changed content without confusing file headers for %j to %j", (before, after, additions, deletions) => {
		expect(diffStat(before, after)).toEqual({ additions, deletions });
		const patch = unifiedDiff(before, after, "notes.txt", "notes.txt");
		if (before === after) expect(patch).toBe("");
		else expect(applyPatch(before, patch)).toBe(after);
	});

	it("round-trips large files with sparse changes", () => {
		const source = `${"row\n".repeat(20000)}middle\n${"tail\n".repeat(20000)}`;
		const updated = source.replace("middle", "changed");
		const patch = unifiedDiff(source, updated, "data.txt", "data.txt");
		expect(patch.length).toBeLessThan(300);
		expect(applyPatch(source, patch)).toBe(updated);
		expect(diffStat(source, updated)).toEqual({ additions: 1, deletions: 1 });
	});

	it("returns an applicable replacement beyond the bounded diff search", () => {
		const before = `${"old\n".repeat(2000)}end`;
		const after = `${"new\n".repeat(2000)}finish`;
		const patch = unifiedDiff(before, after, "data.txt", "data.txt");
		expect(applyPatch(before, patch)).toBe(after);
		expect(diffStat(before, after)).toEqual({ additions: 2001, deletions: 2001 });
	});
});
