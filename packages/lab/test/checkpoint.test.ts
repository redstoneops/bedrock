import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "@bedrock/protocol";
import { describe, expect, it, onTestFinished } from "vitest";
import {
	type AttemptResult,
	createMissionRunner,
	LabInterrupted,
	listPendingRuns,
	listRuns,
	loadRun,
	type RunSuiteOptions,
	resolveLabLimits,
	runSuite,
} from "../src/index.ts";

function trial(taskId: string, passed = true): AttemptResult {
	return {
		taskId,
		finalState: "passed",
		evaluation: { kind: "holdout", passed },
		holdoutPassed: passed,
		costUsd: 0.25,
		tokens: 7,
		turns: 2,
		wallClockMs: 11,
	};
}

function scenario(run = (id: string, attempt: number) => trial(id, attempt === 2)) {
	const root = mkdtempSync(join(tmpdir(), "bedrock-lab-resume-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const runsDir = join(root, "runs");
	const fixture = join(root, "fixture");
	mkdirSync(fixture);
	const grader = join(fixture, "holdout.js");
	writeFileSync(grader, "42");
	const calls: string[] = [];
	const checkpoint = { runsDir, runnerId: "custom-v1" };
	const options: RunSuiteOptions = {
		checkpoint,
		suite: {
			name: "suite",
			description: "",
			tasks: ["a", "b"].map((id) => ({ id, goal: "work", fixture, gate: ["true"], holdout: ["node holdout.js"] })),
		},
		config: defaultConfig(),
		attempts: 2,
		runner: async (task, _config, attempt) => {
			calls.push(`${task.id}${attempt}`);
			return run(task.id, attempt);
		},
	};
	const interrupt = async (after: number) => {
		const stop = new AbortController();
		let steps = 0;
		const invocation = runSuite({
			...options,
			checkpoint: { ...checkpoint, signal: stop.signal },
			onAttempt: () => {
				if (++steps === after) stop.abort();
			},
		});
		const failure = await invocation.catch((e: LabInterrupted) => e);
		if (!(failure instanceof LabInterrupted)) throw new Error("expected interruption");
		return failure.progress;
	};
	const resume = (resume: boolean | string = true) => runSuite({ ...options, checkpoint: { ...checkpoint, resume } });
	return { grader, calls, options, interrupt, resume, checkpoint, runsDir };
}

describe("checkpointed lab runs", () => {
	it("saves before reporting and preserves failed holdouts at their original repeat", async () => {
		const { calls, runsDir, options, checkpoint } = scenario();
		const stop = new AbortController();
		const seen: string[] = [];
		await expect(
			runSuite({
				...options,
				checkpoint: { ...checkpoint, signal: stop.signal },
				onAttempt: (result) => {
					seen.push(`${result.taskId}${result.attempt}`);
					if (seen.length === 3) {
						stop.abort();
						result.holdoutPassed = true;
						if (listPendingRuns(runsDir)[0]?.reusable === 3) throw new Error("progress unavailable");
					}
				},
			}),
		).rejects.toMatchObject({ progress: { reusable: 3, total: 4 } });
		expect(listRuns(runsDir)).toEqual([]);
		const [pending] = listPendingRuns(runsDir);
		expect(pending).not.toHaveProperty("metrics");
		const dir = join(runsDir, pending.runId);
		expect(loadRun(dir)).toBeUndefined();
		const metadata = readFileSync(join(dir, "checkpoint", "manifest.json"), "utf8");
		expect(metadata).not.toContain("custom-v1");
		expect(metadata).not.toContain(runsDir);
		writeFileSync(join(dir, "checkpoint", "3.json.dead.tmp"), "{");
		const result = await runSuite({
			...options,
			checkpoint: { ...checkpoint, resume: true },
			onAttempt: (a) => {
				seen.push(`${a.taskId}${a.attempt}`);
			},
		});
		expect(result.runId).toBe(pending.runId);
		expect(result.startedAt).toBe(pending.startedAt);
		expect(result.recovery?.reused).toBe(3);
		expect(result.observerErrors).toEqual(["b #1: progress unavailable"]);
		expect(seen).toEqual(["a1", "a2", "b1", "b2"]);
		expect(calls).toEqual(seen);
		expect(result.metrics).toEqual({
			tokens: 28,
			wallClockMs: 44,
			costPerSolved: 0.5,
			solved: 2,
			tasks: 2,
			passAt1: 0,
			bestAtK: 1,
			falseCompletionRate: 0.5,
		});
		expect(listPendingRuns(runsDir)).toEqual([]);
		expect(existsSync(join(dir, "checkpoint"))).toBe(false);
		expect(listRuns(runsDir)).toEqual([result]);
	});
	it("refuses incomplete or inconsistent measurements before showing progress", async () => {
		const { options, runsDir } = scenario((id) => ({ ...trial(id), tokens: Number.NaN }));
		let reported = 0;
		await expect(
			runSuite({
				...options,
				onAttempt: () => {
					reported++;
				},
			}),
		).rejects.toThrow("resource measurements");
		expect(reported).toBe(0);
		expect(listPendingRuns(runsDir)[0].reusable).toBe(0);
		expect(listRuns(runsDir)).toEqual([]);
	});
	it.each(["error", "cancelled", "replay", "missing"])(
		"reruns a %s slot but keeps later complete attempts",
		async (kind) => {
			let first = true;
			const { calls, interrupt, resume } = scenario((id) => {
				if (!first) return trial(id);
				first = false;
				if (kind === "error") throw new Error("executor down");
				if (kind === "cancelled") return { ...trial(id), finalState: "cancelled" };
				if (kind === "replay")
					return { ...trial(id), holdoutPassed: false, evaluation: { kind: "visible-replay", passed: true } };
				return { ...trial(id), evaluation: undefined };
			});
			const pending = await interrupt(2);
			expect(pending.reusable).toBe(1);
			const run = await resume();
			expect(calls).toEqual(["a1", "a2", "a1", "b1", "b2"]);
			expect(run.attempts).toHaveLength(4);
			expect(run.recovery?.reused).toBe(1);
		},
	);
	it("rebuilds the final files after an interruption during publication", async () => {
		const { calls, runsDir, interrupt, resume } = scenario();
		const { runId } = await interrupt(4);
		writeFileSync(join(runsDir, runId, "attempts.jsonl"), "{");
		expect(listRuns(runsDir)).toEqual([]);
		expect((await resume(runId)).recovery?.reused).toBe(4);
		expect(listRuns(runsDir)[0].attempts).toHaveLength(4);
		await expect(resume(runId)).rejects.toThrow("not a pending");
		await expect(resume()).rejects.toThrow("no compatible");
		expect(calls).toHaveLength(4);
	});
	it("survives a second interruption without repeating a committed trial", async () => {
		const { calls, runsDir, interrupt, resume, options, checkpoint } = scenario();
		const { runId } = await interrupt(1);
		const stop = new AbortController();
		await expect(
			runSuite({
				...options,
				checkpoint: { ...checkpoint, resume: runId, signal: stop.signal },
				onAttempt: () => stop.abort(),
			}),
		).rejects.toMatchObject({ progress: { runId, reusable: 2, total: 4 } });
		expect(listRuns(runsDir)).toEqual([]);
		expect((await resume()).recovery?.reused).toBe(2);
		expect(calls).toEqual(["a1", "a2", "b1", "b2"]);
	});
	it("rejects an inconsistent independent verdict instead of caching a solve", async () => {
		const { options, runsDir } = scenario((id) => ({ ...trial(id), holdoutPassed: false }));
		await expect(runSuite(options)).rejects.toThrow("consistent independent verdict");
		expect(listPendingRuns(runsDir)[0].reusable).toBe(0);
		expect(listRuns(runsDir)).toEqual([]);
	});
	it("checks effective native worker limits before a direct, in-memory or persisted run", async () => {
		const { options, runsDir } = scenario();
		let workers = 0;
		const runner = createMissionRunner({
			makeAi: () => {
				workers++;
				throw new Error("unexpected worker");
			},
		});
		const config = options.config;
		config.loop.maxParallelWorkers = 0.5;
		await expect(runner(options.suite.tasks[0], config, 1)).rejects.toThrow("--parallel");
		await expect(runSuite({ ...options, runner, checkpoint: undefined })).rejects.toThrow("--parallel");
		await expect(runSuite({ ...options, runner })).rejects.toThrow("--parallel");
		expect(existsSync(runsDir)).toBe(false);
		expect(workers).toBe(0);
		config.loop.maxParallelWorkers = 1;
		expect(resolveLabLimits(config, { turnCap: 1, maxAttempts: 1 })).toEqual({
			attempts: 1,
			parallel: 1,
			turnCap: 1,
			maxAttempts: 1,
		});
		expect(() => resolveLabLimits(config, { turnCap: Number.NaN })).toThrow("--turns");
		expect(() => resolveLabLimits(config, { maxAttempts: Number.MAX_SAFE_INTEGER + 1 })).toThrow("--max-attempts");
		expect(() => resolveLabLimits(config, { attempts: 1.5 })).toThrow("--attempts");
	});
	it("rejects self-modifying storage before opening a checkpoint", async () => {
		const { options, calls, checkpoint } = scenario();
		const runsDir = join(options.suite.tasks[0].fixture!, "runs");
		await expect(runSuite({ ...options, checkpoint: { ...checkpoint, runsDir } })).rejects.toThrow(
			"outside the fixture",
		);
		expect(existsSync(runsDir)).toBe(false);
		expect(calls).toEqual([]);
	});
	it("stops before reusing an evaluator that changed between repeats", async () => {
		const { options, calls, grader, runsDir, resume } = scenario();
		await expect(runSuite({ ...options, onAttempt: () => writeFileSync(grader, "changed") })).rejects.toThrow(
			"evaluator changed",
		);
		expect(calls).toEqual(["a1"]);
		expect(listRuns(runsDir)).toEqual([]);
		expect(listPendingRuns(runsDir)[0].reusable).toBe(1);
		writeFileSync(grader, "42");
		expect((await resume()).recovery?.reused).toBe(1);
		expect(calls).toEqual(["a1", "a2", "b1", "b2"]);
	});
	it("does not save a positive verdict if the fixture changes during work", async () => {
		const { options, grader, runsDir, calls } = scenario((id) => {
			writeFileSync(grader, "changed");
			return trial(id);
		});
		let observed = 0;
		await expect(
			runSuite({
				...options,
				onAttempt: () => {
					observed++;
				},
			}),
		).rejects.toThrow("evaluator changed");
		expect(observed).toBe(0);
		expect(calls).toEqual(["a1"]);
		expect(listPendingRuns(runsDir)[0].reusable).toBe(0);
	});
	it("checks captured mission settings again after opening the run", async () => {
		const { options, checkpoint, runsDir } = scenario();
		const settings = {
			makeAi: () => {
				throw new Error("unexpected worker");
			},
			maxAttempts: 1,
		};
		await expect(
			runSuite({
				...options,
				runner: createMissionRunner(settings),
				checkpoint: {
					...checkpoint,
					onOpen: () => {
						settings.maxAttempts = 2;
					},
				},
			}),
		).rejects.toThrow("runner settings changed");
		expect(listPendingRuns(runsDir)[0].reusable).toBe(0);
	});
	it.each(["different", "missing"])(
		"rejects a %s task digest even if a custom runner ignores the prior digest",
		async (kind) => {
			let digest: string | undefined = "a".repeat(64);
			const { interrupt, resume, runsDir } = scenario((id) => ({
				...trial(id),
				inputs: digest
					? {
							taskDigest: id === "a" ? digest : "c".repeat(64),
							workerModels: ["script/test"],
							turnCap: 1,
							parallel: 1,
							maxAttempts: 1,
							modelPlanning: false,
							pinnedModel: true,
						}
					: undefined,
			}));
			await interrupt(1);
			digest = kind === "different" ? "b".repeat(64) : undefined;
			await expect(resume()).rejects.toThrow("initial task inputs changed");
			expect(listRuns(runsDir)).toEqual([]);
			expect(listPendingRuns(runsDir)[0].reusable).toBe(1);
			digest = "a".repeat(64);
			const result = await resume();
			expect(result.recovery?.reused).toBe(1);
			expect(result.metrics.solved).toBe(2);
		},
	);
	it("blocks changed inputs before any calls and lets a compatible run continue", async () => {
		const { options, grader, checkpoint, calls, interrupt, resume } = scenario();
		const { runId } = await interrupt(1);
		const selected = { ...checkpoint, resume: runId };
		await expect(runSuite({ ...options, checkpoint: { ...selected, runnerId: "custom-v2" } })).rejects.toThrow(
			"incompatible",
		);
		await expect(runSuite({ ...options, checkpoint: selected, attempts: 1 })).rejects.toThrow("incompatible");
		const previousLimit = options.config.loop.workerTurnCap;
		options.config.loop.workerTurnCap = (previousLimit ?? 120) + 1;
		await expect(resume()).rejects.toThrow("no compatible");
		if (previousLimit === undefined) delete options.config.loop.workerTurnCap;
		else options.config.loop.workerTurnCap = previousLimit;
		writeFileSync(grader, "changed");
		await expect(resume(runId)).rejects.toThrow("incompatible");
		writeFileSync(grader, "42");
		options.suite.tasks.reverse();
		await expect(resume(runId)).rejects.toThrow("incompatible");
		options.suite.tasks.reverse();
		expect(calls).toEqual(["a1"]);
		await resume(runId);
		expect(calls).toEqual(["a1", "a2", "b1", "b2"]);
	});
	it("requires an explicit ID when two incomplete runs match", async () => {
		const { calls, runsDir, interrupt, resume } = scenario();
		const first = await interrupt(1);
		const second = await interrupt(1);
		await expect(resume()).rejects.toThrow("multiple compatible");
		await expect(resume("../other")).rejects.toThrow("invalid lab run ID");
		expect(calls).toEqual(["a1", "a1"]);
		expect((await resume(second.runId)).runId).toBe(second.runId);
		expect(listPendingRuns(runsDir)).toEqual([first]);
	});
	it("does not permit a second writer or close the first writer on rejection", async () => {
		const { calls, options, checkpoint, resume } = scenario();
		await runSuite({
			...options,
			checkpoint: {
				...checkpoint,
				onOpen: async ({ runId }) => {
					await expect(resume(runId)).rejects.toThrow("already active");
					await expect(resume()).rejects.toThrow("already active");
					expect(calls).toHaveLength(0);
				},
			},
		});
		expect(calls).toEqual(["a1", "a2", "b1", "b2"]);
	});
	it.each(["manifest", "trial", "reordered", "gap"])("detects a damaged %s before resuming", async (kind) => {
		const { calls, runsDir, interrupt, resume } = scenario();
		const { runId } = await interrupt(2);
		const dir = join(runsDir, runId, "checkpoint");
		const first = join(dir, "0.json");
		if (kind === "manifest") writeFileSync(join(dir, "manifest.json"), "{");
		if (kind === "trial") writeFileSync(first, readFileSync(first, "utf8").replace('"tokens":7', '"tokens":9'));
		if (kind === "reordered") writeFileSync(first, readFileSync(join(dir, "1.json")));
		if (kind === "gap") rmSync(first);
		await expect(resume(runId)).rejects.toThrow("checkpoint");
		expect(calls).toHaveLength(2);
		expect(listRuns(runsDir)).toEqual([]);
		const skipped: string[] = [];
		expect(listPendingRuns(runsDir, (id) => skipped.push(id))).toEqual([]);
		expect(skipped).toEqual([runId]);
	});
	it("propagates storage errors separately from observer or runner failures", async () => {
		const { options, runsDir, checkpoint, calls } = scenario();
		let reported = false;
		await expect(
			runSuite({
				...options,
				checkpoint: {
					...checkpoint,
					onOpen: ({ runId }) => {
						mkdirSync(join(runsDir, runId, "checkpoint", "0.json"));
					},
				},
				onAttempt: () => {
					reported = true;
				},
			}),
		).rejects.toThrow();
		expect(calls).toHaveLength(1);
		expect(reported).toBe(false);
		expect(listRuns(runsDir)).toEqual([]);
	});
});
