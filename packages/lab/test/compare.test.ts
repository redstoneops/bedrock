import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "@bedrock/protocol";
import { describe, expect, it, onTestFinished } from "vitest";
import { compareRuns, type RunRecord, reportComparison, runSuite, saveRun } from "../src/index.ts";

async function sample(id: string, pass: string[], attempts = 2): Promise<RunRecord> {
	const run = await runSuite({
		suite: {
			name: "jobs",
			description: "examples",
			tasks: ["a", "b", "c", "d"].map((id) => ({ id, goal: id, gate: ["true"], holdout: ["node hidden.js"] })),
		},
		config: defaultConfig(),
		attempts,
		runner: async (task, _, n) => {
			const passed = pass.includes(task.id) || n > 1;
			return {
				taskId: task.id,
				finalState: "passed",
				holdoutPassed: passed,
				evaluation: { kind: "holdout", passed },
				inputs: {
					taskDigest: task.id.repeat(64),
					workerModels: ["fixed/flash"],
					turnCap: 5,
					parallel: 1,
					maxAttempts: 1,
					modelPlanning: false,
					pinnedModel: true,
				},
				costUsd: 0.001,
				wallClockMs: 42,
				tokens: 123,
				turns: 3,
			};
		},
	});
	return { ...run, runId: id };
}

describe("matched lab comparisons", () => {
	it("matches by task, separates first attempts from retries and recomputes evidence", async () => {
		const baseline = await sample("a", ["a", "b"]);
		const candidate = await sample("b", ["b", "c"]);
		candidate.attempts.sort((a, b) => b.taskId.localeCompare(a.taskId));
		candidate.metrics.solved = 100;
		const result = compareRuns(baseline, candidate);
		expect(result).toMatchObject({
			tasks: 4,
			attemptsPerTask: 2,
			gains: ["c"],
			regressions: ["a"],
			bothSolved: ["b"],
			bothUnsolved: ["d"],
			changedSettings: [],
			candidate: { solved: 4, passAt1: 0.5, bestAtK: 1, falseCompletionRate: 0.25, wallClockMs: 336, tokens: 984 },
		});
		expect(result.candidate.totalUsd).toBeCloseTo(0.008);
		expect(reportComparison(result)).toContain("paired tasks 4");
		expect(reportComparison(result)).toContain("Lost    a");
	});
	it("calls out fallback models and differences in configuration", async () => {
		const before = await sample("x", ["b"]);
		const after = await sample("y", ["b"]);
		after.config.web = "off";
		after.attempts[0].inputs!.workerModels.push("other/pro");
		expect(compareRuns(before, after).changedSettings).toEqual(["web", "workerModels"]);
	});
	it("refuses different trial counts and identical reports", async () => {
		const a = await sample("x", []);
		const b = await sample("y", [], 1);
		expect(() => compareRuns(a, a)).toThrow("different runs");
		expect(() => compareRuns(a, b)).toThrow("attempt counts");
	});
	const errors: [string, (run: RunRecord) => void][] = [
		[
			"run plan",
			(run) => {
				delete run.plan;
			},
		],
		[
			"different task inputs",
			(run) => {
				run.attempts[1].inputs!.taskDigest = "f".repeat(64);
			},
		],
		[
			"task digest",
			(run) => {
				delete run.attempts[0].inputs;
			},
		],
		[
			"runner error",
			(run) => {
				run.attempts[0].error = "cancelled";
			},
		],
		[
			"independent verdict",
			(run) => {
				run.attempts[0].evaluation = { kind: "visible-replay", passed: true };
			},
		],
		[
			"independent verdict",
			(run) => {
				run.attempts[0].holdoutPassed = true;
			},
		],
		[
			"reordered attempts",
			(run) => {
				run.attempts[0].attempt = 2;
			},
		],
		[
			"worker settings",
			(run) => {
				run.attempts[0].inputs!.workerModels = [];
			},
		],
		[
			"final state",
			(run) => {
				Object.assign(run.attempts[0], { finalState: "unknown" });
			},
		],
		[
			"measurements",
			(run) => {
				run.attempts[0].costUsd = NaN;
			},
		],
		[
			"attempts",
			(run) => {
				run.attempts.pop();
			},
		],
		[
			"unexpected task",
			(run) => {
				run.attempts[0].taskId = "extra";
			},
		],
		[
			"promotion splits",
			(run) => {
				run.plan!.reserved = ["d"];
			},
		],
	];
	it.each(errors)("rejects unpaired evidence: %s", async (message, change) => {
		const a = await sample("x", []);
		const b = await sample("y", []);
		change(b);
		expect(() => compareRuns(a, b)).toThrow(message);
	});
});

it("compares saved run IDs from this project in the CLI without a provider", async () => {
	const root = mkdtempSync(join(tmpdir(), "bedrock-lab-compare-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const dir = join(root, ".bedrock", "lab", "runs");
	saveRun(dir, await sample("run_base", ["a", "b"]));
	saveRun(dir, await sample("run_next", ["a", "c"]));
	const result = spawnSync(
		process.execPath,
		[
			"--conditions=bedrock-source",
			join(import.meta.dirname, "../../cli/src/main.ts"),
			"lab",
			"compare",
			"run_base",
			"run_next",
		],
		{
			cwd: root,
			encoding: "utf8",
			env: { ...process.env, HOME: root, BEDROCK_HOME: join(root, "home"), BEDROCK_SCRIPT: undefined },
		},
	);
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toContain("gains 1 · regressions 1");
	expect(result.stdout).toContain("Lost    b");
	expect(result.stdout).toContain("Gained  c");
});
