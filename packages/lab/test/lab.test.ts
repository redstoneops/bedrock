import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "@bedrock/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
	type ArchiveEntry,
	type AttemptResult,
	type BenchTask,
	computeMetrics,
	evolve,
	formatLabCost,
	listRuns,
	paretoFront,
	reportRun,
	runSuite,
	saveRun,
} from "../src/index.ts";

const dirs: string[] = [];
function temp(): string {
	const dir = mkdtempSync(join(tmpdir(), "bedrock-lab-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function attempt(
	taskId: string,
	finalState: AttemptResult["finalState"],
	holdoutPassed: boolean,
	costUsd = 1,
): AttemptResult {
	return { taskId, finalState, holdoutPassed, costUsd, wallClockMs: 1000, tokens: 100, turns: 3 };
}

describe("metrics", () => {
	it("computes pass@1, best@k, false completion and cost per solve", () => {
		const metrics = computeMetrics([
			attempt("a", "passed", true, 2),
			attempt("b", "failed", false, 1),
			attempt("b", "passed", true, 1),
			// Claims success but the holdout fails: a false completion.
			attempt("c", "passed", false, 1),
			attempt("c", "failed", false, 1),
		]);
		expect(metrics.tasks).toBe(3);
		expect(metrics.passAt1).toBeCloseTo(1 / 3, 5);
		expect(metrics.bestAtK).toBeCloseTo(2 / 3, 5);
		expect(metrics.falseCompletionRate).toBeCloseTo(1 / 3, 5);
		expect(metrics.costPerSolved).toBeCloseTo(6 / 2, 5);
		expect(metrics.solved).toBe(2);
	});

	it("keeps first attempts, retry costs and claim counts stable on interleaved histories", () => {
		const trials: AttemptResult[] = [];
		for (let index = 0; index < 1000; index++) {
			trials.push(
				attempt("a", index === 999 ? "passed" : "failed", index === 999, 0.125),
				attempt("b", "passed", index === 0, 0.125),
				{ ...attempt("c", "passed", false, 0.125), evaluation: { kind: "visible-replay", passed: true } },
			);
		}
		Object.freeze(trials);
		expect(computeMetrics(trials)).toEqual({
			tasks: 3,
			solved: 2,
			passAt1: 1 / 3,
			bestAtK: 2 / 3,
			falseCompletionRate: 999 / 1001,
			costPerSolved: 187.5,
			tokens: 300000,
			wallClockMs: 3000000,
		});
	});
	it("reports no cost per solve when nothing was solved", () => {
		const metrics = computeMetrics([attempt("a", "failed", false)]);
		expect(metrics.costPerSolved).toBeUndefined();
		expect(metrics.falseCompletionRate).toBe(0);
	});
});

describe("runSuite", () => {
	const suite = {
		name: "smoke",
		description: "two tasks",
		tasks: [
			{ id: "a", goal: "do a", gate: ["true"], tags: ["hard"] },
			{ id: "b", goal: "do b", gate: ["true"], tags: ["easy"] },
		] satisfies BenchTask[],
	};

	it("runs every task, records attempts and survives a throwing runner", async () => {
		const config = defaultConfig();
		const seen: string[] = [];
		const run = await runSuite({
			suite,
			config,
			attempts: 2,
			runner: async (task, _config, attemptNumber) => {
				seen.push(`${task.id}:${attemptNumber}`);
				if (task.id === "b") throw new Error("boom");
				return attempt(task.id, attemptNumber === 1 ? "failed" : "passed", attemptNumber === 2);
			},
		});
		expect(seen).toEqual(["a:1", "a:2", "b:1", "b:2"]);
		expect(run.attempts).toHaveLength(4);
		expect(run.attempts.find((result) => result.taskId === "b")?.error).toBe("boom");
		expect(run.metrics.bestAtK).toBeCloseTo(0.5, 5);
		expect(reportRun(run)).toContain("1/2 solved");
	});

	it("does not let a progress callback change scores or create phantom attempts", async () => {
		let callbacks = 0;
		const run = await runSuite({
			suite,
			config: defaultConfig(),
			runner: async (task) => attempt(task.id, "passed", true),
			onAttempt: async (progress) => {
				callbacks++;
				progress.holdoutPassed = false;
				if (callbacks === 1) throw new Error("progress sink offline");
			},
		});
		expect(callbacks).toBe(2);
		expect(run.attempts).toHaveLength(2);
		expect(run.metrics.solved).toBe(2);
		expect(run.observerErrors).toEqual(["a #1: progress sink offline"]);
		expect(reportRun(run)).toContain("reporting errors: 1");
	});

	it("rejects mismatched task identities and inconsistent runner outputs", async () => {
		const run = await runSuite({
			suite,
			config: defaultConfig(),
			runner: async (task) =>
				task.id === "a"
					? attempt("b", "passed", true)
					: { ...attempt("b", "passed", true), error: "worker stopped unexpectedly" },
		});
		expect(run.attempts.map((item) => item.taskId)).toEqual(["a", "b"]);
		expect(run.metrics.solved).toBe(0);
		expect(run.metrics.tasks).toBe(2);
		expect(reportRun(run)).toContain("runner errors: 2");
	});

	it("keeps the suite configuration and task stable across repeats", async () => {
		const config = defaultConfig();
		const original = config.loop.workerTurnCap;
		const caps: Array<number | undefined> = [];
		const run = await runSuite({
			suite,
			config,
			attempts: 2,
			runner: async (task, current) => {
				caps.push(current.loop.workerTurnCap);
				current.loop.workerTurnCap = 0;
				const id = task.id;
				task.id = "other";
				return attempt(id, "passed", true);
			},
		});
		expect(caps).toEqual([original, original, original, original]);
		expect(run.config.loop.workerTurnCap).toBe(original);
		expect(run.attempts.map((item) => item.taskId)).toEqual(["a", "a", "b", "b"]);
	});

	it("retains sub-cent estimates, elapsed milliseconds and the false-completion denominator", async () => {
		const run = await runSuite({
			suite,
			config: defaultConfig(),
			runner: async (task) => ({ ...attempt(task.id, "passed", task.id === "a", 0.002), wallClockMs: 65 }),
		});
		const report = reportRun(run);
		expect(report).toContain("cost/solved $0.004 · total $0.004 · 130ms");
		expect(report).toContain("false completion 50.0% (1/2)");
		expect(formatLabCost(0)).toBe("$0.00");
		expect(formatLabCost(0.000004)).toBe("$0.000004");
		expect(formatLabCost(3e-7)).toBe("<$0.000001");
		expect(formatLabCost(NaN)).toBe("n/a");
	});

	it("shows spend even when no attempt can claim a solve", async () => {
		const run = await runSuite({
			suite,
			config: defaultConfig(),
			runner: async (task) => attempt(task.id, "failed", false, 0.001),
		});
		expect(reportRun(run)).toContain("cost/solved n/a · total $0.002");
		expect(reportRun(run)).toContain("false completion n/a (0 claims)");
	});

	it("filters by tag", async () => {
		const run = await runSuite({
			suite,
			config: defaultConfig(),
			tags: ["hard"],
			runner: async (task) => attempt(task.id, "passed", true),
		});
		expect(run.attempts.map((result) => result.taskId)).toEqual(["a"]);
	});

	it("keeps simultaneous runs distinct and refuses to overwrite an existing run", async () => {
		const dir = temp();
		const options = {
			suite,
			config: defaultConfig(),
			runner: async (task: BenchTask) => attempt(task.id, "passed", true),
		};
		const runs = await Promise.all(Array.from({ length: 16 }, () => runSuite(options)));
		for (const run of runs) saveRun(dir, run);
		expect(listRuns(dir)).toHaveLength(16);
		expect(() => saveRun(dir, { ...runs[0], label: "replacement" })).toThrow();
		expect(listRuns(dir).every((run) => run.label === suite.name)).toBe(true);
	});

	it("does not publish partial reports or reserve a failed ID forever", async () => {
		const dir = temp();
		const run = await runSuite({
			suite,
			config: defaultConfig(),
			runner: async (task) => attempt(task.id, "passed", true),
		});
		const broken = {
			...run,
			toJSON: () => {
				throw new Error("not serializable");
			},
		};
		expect(() => saveRun(dir, broken)).toThrow("not serializable");
		expect(readdirSync(dir)).toEqual([]);
		saveRun(dir, run);
		expect(listRuns(dir)).toHaveLength(1);
	});

	it("saves and lists runs from disk", async () => {
		const dir = temp();
		const run = await runSuite({
			suite,
			config: defaultConfig(),
			runner: async (task) => attempt(task.id, "passed", true),
		});
		saveRun(dir, run);
		expect(listRuns(dir)[0].runId).toBe(run.runId);
	});
});

describe("evolve", () => {
	it("keeps a Pareto archive and promotes only on held-out evidence", async () => {
		const base = { id: "base", description: "hand-tuned", config: defaultConfig() };
		const better = { id: "better", description: "widen earlier", config: defaultConfig() };
		const worse = { id: "worse", description: "narrow", config: defaultConfig() };
		const runFor = (variant: string, success: number, cost: number) => ({
			runId: `run_${variant}`,
			label: "suite",
			startedAt: "t",
			finishedAt: "t",
			config: defaultConfig(),
			variant,
			attempts: [],
			metrics: {
				passAt1: success,
				bestAtK: success,
				falseCompletionRate: 0,
				costPerSolved: cost,
				wallClockMs: 0,
				tokens: 0,
				solved: 0,
				tasks: 1,
			},
		});
		const result = await evolve({
			base,
			search: async () => [{ id: "a" }],
			evaluate: async (variant) =>
				runFor(
					variant.id,
					variant.id === "better" ? 0.9 : variant.id === "worse" ? 0.2 : 0.5,
					variant.id === "better" ? 2 : 1,
				),
			propose: async () => [better, worse],
			evaluateHoldout: async (variant) => ({ success: variant.id === "better" ? 0.85 : 0.4, costPerSolved: 2 }),
			holdoutThreshold: 0.8,
			rounds: 1,
		});
		expect(result.promoted?.variant.id).toBe("better");
		expect(result.log.join("\n")).toContain("holdout 85.0% (threshold met)");
		const front = paretoFront(result.archive as ArchiveEntry[]);
		expect(front.map((entry) => entry.variant.id)).toContain("better");
		expect(front.map((entry) => entry.variant.id)).not.toContain("worse");
	});

	it("promotes nothing when the holdout is not met", async () => {
		const base = { id: "base", description: "base", config: defaultConfig() };
		const result = await evolve({
			base,
			search: async () => [],
			evaluate: async () => ({
				runId: "r",
				label: "s",
				startedAt: "t",
				finishedAt: "t",
				config: defaultConfig(),
				variant: "base",
				attempts: [],
				metrics: {
					passAt1: 0.2,
					bestAtK: 0.2,
					falseCompletionRate: 0,
					costPerSolved: 1,
					wallClockMs: 0,
					tokens: 0,
					solved: 0,
					tasks: 1,
				},
			}),
			propose: async () => [],
			evaluateHoldout: async () => ({ success: 0.3, costPerSolved: 1 }),
			holdoutThreshold: 0.8,
			rounds: 1,
		});
		expect(result.promoted).toBeUndefined();
		expect(result.log.at(-1)).toContain("nothing promoted");
	});
});
