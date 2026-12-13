import { expect, it } from "vitest";
import { benchmarkVerdicts } from "./verdicts.ts";

it("selects and reports a pass only with complete evidence for the candidate", async () => {
	const { summary, cases } = await benchmarkVerdicts();
	expect(summary.controls).toBeGreaterThan(0);
	expect(summary.invalid).toBeGreaterThan(0);
	expect(cases.filter((row) => !row.correct)).toEqual([]);
});
