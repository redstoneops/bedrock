import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "@bedrock/protocol";
import { describe, expect, it, onTestFinished } from "vitest";
import { loadSuite, runSuite } from "../src/index.ts";

const job = { id: "only", goal: "fix", gate: ["node test.cjs"], tags: ["search"] };
const suite = { name: "jobs", description: "worker tasks", tasks: [job] };

function readSuite(manifest: unknown) {
	const dir = mkdtempSync(join(tmpdir(), "bedrock-suite-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "suite.json");
	writeFileSync(path, JSON.stringify(manifest));
	return loadSuite(path);
}

describe("suite preflight", () => {
	it("rejects duplicate tasks before they collapse the denominator", () => {
		expect(() => readSuite({ ...suite, tasks: [job, { ...job, goal: "other" }] })).toThrow(/duplicate.*only/);
	});

	it.each([
		{ id: " " },
		{ goal: "" },
		{ gate: [""] },
		{ gate: ["node test.cjs", 3] },
		{ holdout: [] },
		{ holdout: ["   "] },
		{ holdout: "test" },
		{ tags: "search" },
		{ maxUsd: -1 },
	])("rejects malformed tasks including %o", (invalid) => {
		expect(() => readSuite({ ...suite, tasks: [{ ...job, ...invalid }] })).toThrow(/task/);
	});

	it("catches mistakes in reserved task identifiers", () => {
		expect(() => readSuite({ ...suite, holdoutTasks: ["typo"] })).toThrow(/typo/);
		expect(() => readSuite({ ...suite, holdoutTasks: ["only", "only"] })).toThrow(/duplicate/);
	});

	it("permits a holdout-only task", () => {
		expect(readSuite({ ...suite, tasks: [{ ...job, gate: [], holdout: ["node holdout.js"] }] }).tasks).toHaveLength(
			1,
		);
	});

	it.each([0, -1, 0.5, NaN, Infinity])("refuses attempts=%s before starting any calls", async (attempts) => {
		let calls = 0;
		const options = {
			suite,
			attempts,
			config: defaultConfig(),
			runner: async () => {
				calls++;
				throw new Error("must not run");
			},
		};
		await expect(runSuite(options)).rejects.toThrow(/positive.*integer/);
		expect(calls).toBe(0);
	});

	it("refuses empty and ambiguous runs from programmatic suites", async () => {
		const options = {
			config: defaultConfig(),
			runner: async () => {
				throw new Error("must not run");
			},
		};
		await expect(runSuite({ ...options, suite, tags: ["typo"] })).rejects.toThrow(/no tasks.*typo/);
		await expect(runSuite({ ...options, suite: { ...suite, tasks: [job, job] } })).rejects.toThrow(/duplicate/);
		await expect(runSuite({ ...options, suite: { ...suite, tasks: [] } })).rejects.toThrow(/no tasks/);
	});
});
