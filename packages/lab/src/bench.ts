// @bedrock/lab: Beacon. Benchmarks, metrics and ablations.
//
// A run is only meaningful if it records what configuration produced it and
// whether the *holdout* passed. False completion — a run that claims success
// while the holdout fails — is a first-class metric, not an afterthought.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { BedrockConfig, FinalState, GateResult } from "@bedrock/protocol";
import { atomicWrite, type CheckpointOptions, LabInterrupted, openCheckpoint } from "./checkpoint.ts";
import { bindRun, type CheckpointIdentity, runnerSettings } from "./identity.ts";
import { recordedTrials, TaskInputChanged, validateTrial } from "./trials.ts";

export interface BenchTask {
	id: string;
	/** What the agent is told to do. */
	goal: string;
	/** Repository fixture or setup command the harness runs before starting. */
	setup?: string;
	/** Visible checks the worker sees. */
	gate: string[];
	/** Checks only the evaluator runs; a pass without these is a false completion. */
	holdout?: string[];
	/** Per-task dollar limit. Cannot raise the configured budget. */
	maxUsd?: number;
	/** Tags used by ablations and splits (e.g. "hard", "long"). */
	tags?: string[];
	/** Directory copied into a fresh git repository as the task's starting state (relative to the suite file). */
	fixture?: string;
	/** Where the task came from, for adapters (e.g. a Terminal-Bench task directory). */
	source?: { kind: "local" | "terminal-bench"; dir: string };
}

export interface TrialInputs {
	/** Digest of the actual Git tree, task contract and withheld evaluator bytes. */
	taskDigest: string;
	/** Chosen worker followed by any fallback models, in first-use order. */
	workerModels: string[];
	turnCap: number;
	parallel: number;
	maxAttempts: number;
	maxUsd?: number;
	modelPlanning: boolean;
	pinnedModel: boolean;
}

export interface AttemptResult {
	taskId: string;
	/** One-based repeat within its task. */
	attempt?: number;
	/** Recorded by the local mission runner. Older and custom records may lack these. */
	inputs?: TrialInputs;
	finalState: FinalState;
	/** The holdout verdict, computed by the evaluator, not the agent. */
	holdoutPassed: boolean;
	/** Replaying the visible gate gives no evidence of generalization. */
	evaluation?: { kind: "holdout" | "visible-replay"; passed: boolean };
	costUsd: number;
	wallClockMs: number;
	tokens: number;
	turns: number;
	/** Verifier output, for failure classification. */
	gate?: GateResult;
	error?: string;
}

export interface RunRecord {
	runId: string;
	label: string;
	startedAt: string;
	finishedAt: string;
	config: BedrockConfig;
	/** The harness/policy variant under test. */
	variant: string;
	plan?: {
		tasks: string[];
		reserved: string[];
		attemptsPerTask: number;
		runtime: string;
	};
	attempts: AttemptResult[];
	/** Present only on a resumed run. Total reused at the last restart. */
	recovery?: { resumedAt: string; reused: number };
	/** Delivery failures in the optional progress callback, separate from runner failures. */
	observerErrors?: string[];
	metrics: SuiteMetrics;
}

export interface SuiteMetrics {
	/** Fraction of tasks whose first attempt passed the holdout. */
	passAt1: number;
	/** Fraction of tasks where at least one attempt passed (k = attempts per task). */
	bestAtK: number;
	/** Runs that reported passed but failed the holdout. */
	falseCompletionRate: number;
	/** USD per solved task, or undefined when nothing was solved. */
	costPerSolved: number | undefined;
	wallClockMs: number;
	tokens: number;
	solved: number;
	tasks: number;
}

function claimedPass(attempt: AttemptResult): boolean {
	return (
		attempt.error === undefined && attempt.evaluation?.kind !== "visible-replay" && attempt.finalState === "passed"
	);
}

/** Computes the suite metrics. Pure, so the dashboard and tests agree. */
export function computeMetrics(attempts: AttemptResult[]): SuiteMetrics {
	const byTask = new Map<string, AttemptResult[]>();
	// Keep first-attempt order without copying all prior attempts on each retry.
	for (const attempt of attempts) {
		const prior = byTask.get(attempt.taskId);
		if (prior) prior.push(attempt);
		else byTask.set(attempt.taskId, [attempt]);
	}
	const tasks = byTask.size;
	let passAt1 = 0;
	let bestAtK = 0;
	let falseCompletions = 0;
	let claimed = 0;
	let solved = 0;
	let cost = 0;
	let wallClockMs = 0;
	let tokens = 0;
	for (const taskAttempts of byTask.values()) {
		const first = taskAttempts[0];
		if (first && claimedPass(first) && first.holdoutPassed === true) passAt1 += 1;
		if (taskAttempts.some((attempt) => claimedPass(attempt) && attempt.holdoutPassed === true)) {
			bestAtK += 1;
			solved += 1;
		}
		for (const attempt of taskAttempts) {
			if (claimedPass(attempt)) {
				claimed += 1;
				if (attempt.holdoutPassed !== true) falseCompletions += 1;
			}
			cost += attempt.costUsd;
			wallClockMs += attempt.wallClockMs;
			tokens += attempt.tokens;
		}
	}
	return {
		passAt1: tasks === 0 ? 0 : passAt1 / tasks,
		bestAtK: tasks === 0 ? 0 : bestAtK / tasks,
		falseCompletionRate: claimed === 0 ? 0 : falseCompletions / claimed,
		costPerSolved: solved === 0 ? undefined : cost / solved,
		wallClockMs,
		tokens,
		solved,
		tasks,
	};
}

/** A suite manifest, stored next to the tasks in `evals/`. */
export interface SuiteManifest {
	name: string;
	description: string;
	tasks: BenchTask[];
	/** Tasks reserved for promotion decisions; never used to tune. */
	holdoutTasks?: string[];
}

const present = (input: unknown): input is string => typeof input === "string" && input.trim().length > 0;
const stringList = (input: unknown): input is string[] => Array.isArray(input) && input.every(present);

function validateTasks(tasks: BenchTask[], source: string): Set<string> {
	if (!Array.isArray(tasks) || tasks.length === 0) throw new Error(`${source} has no tasks`);
	const ids = new Set<string>();
	for (const task of tasks) {
		// Empty visible gates are allowed on holdout-only tasks. Empty evaluators are never useful.
		if (
			!present(task?.id) ||
			!present(task.goal) ||
			!stringList(task.gate) ||
			(task.holdout !== undefined && (!stringList(task.holdout) || !task.holdout.length)) ||
			(!task.gate.length && !task.holdout?.length)
		)
			throw new Error(
				`task ${task?.id ?? "<unnamed>"} in ${source} needs id, goal, and nonblank gate or holdout commands`,
			);
		if (ids.has(task.id)) throw new Error(`duplicate task id ${task.id} in ${source}`);
		if (task.tags !== undefined && !stringList(task.tags)) throw new Error(`invalid tags for task ${task.id}`);
		if (task.maxUsd !== undefined && (!Number.isFinite(task.maxUsd) || task.maxUsd < 0))
			throw new Error(`invalid maxUsd for task ${task.id}`);
		ids.add(task.id);
	}
	return ids;
}

export function loadSuite(path: string): SuiteManifest {
	const manifest = JSON.parse(readFileSync(path, "utf8")) as SuiteManifest;
	const ids = validateTasks(manifest?.tasks, path);
	if (manifest.holdoutTasks !== undefined) {
		if (!stringList(manifest.holdoutTasks)) throw new Error(`invalid holdoutTasks in ${path}`);
		const reserved = new Set<string>();
		for (const id of manifest.holdoutTasks) {
			if (!ids.has(id)) throw new Error(`unknown holdout task ${id} in ${path}`);
			if (reserved.has(id)) throw new Error(`duplicate holdout task ${id} in ${path}`);
			reserved.add(id);
		}
	}
	for (const task of manifest.tasks) {
		if (task.fixture) task.fixture = resolve(dirname(path), task.fixture);
	}
	return manifest;
}

export type TaskRunner = (
	task: BenchTask,
	config: BedrockConfig,
	attempt: number,
	/** Prior realized inputs on a checkpointed repeat. Check before spending tokens. */
	expectedTaskDigest?: string,
) => Promise<AttemptResult>;

export interface RunSuiteOptions {
	suite: SuiteManifest;
	config: BedrockConfig;
	runner: TaskRunner;
	/** Label describing the harness change for a paired comparison. */
	variant?: string;
	/** Attempts per task, for best@k. Default 1. */
	attempts?: number;
	/** Only tasks with these tags. */
	tags?: string[];
	/** Persist each trial and publish the final run automatically. */
	checkpoint?: CheckpointOptions;
	/** Called once per new attempt, after any checkpoint write. */
	onAttempt?: (result: AttemptResult) => void;
}

function selectSuite(options: RunSuiteOptions) {
	validateTasks(options.suite.tasks, options.suite.name);
	const tasks = options.tags?.length
		? options.suite.tasks.filter((task) => task.tags?.some((tag) => options.tags?.includes(tag)))
		: options.suite.tasks;
	if (!tasks.length) throw new Error(`no tasks matched tags: ${options.tags?.join(", ")}`);
	const attemptsPerTask = options.attempts ?? 1;
	if (!Number.isSafeInteger(attemptsPerTask) || attemptsPerTask <= 0)
		throw new Error("attempts must be a positive integer");
	return {
		tasks,
		plan: {
			tasks: tasks.map((task) => task.id),
			reserved: tasks.filter((task) => options.suite.holdoutTasks?.includes(task.id)).map((task) => task.id),
			attemptsPerTask,
			runtime: `${process.platform}/${process.arch}/node-${process.versions.node}`,
		},
	};
}

/** Compare planned inputs before opening an SDK checkpoint. */
export function checkpointIdentity(options: RunSuiteOptions, runnerId: string): CheckpointIdentity {
	const { tasks, plan } = selectSuite(options);
	return bindRun(options, tasks, plan, runnerId).identity;
}

/** Runs every task in the suite and computes metrics. Failures are data, not crashes. */
export async function runSuite(options: RunSuiteOptions): Promise<RunRecord> {
	const fresh = {
		runId: `run_${Date.now().toString(36)}_${crypto.randomUUID().replaceAll("-", "")}`,
		startedAt: new Date().toISOString(),
	};
	const config = structuredClone(options.config);
	const { runner, onAttempt, variant, checkpoint } = options;
	const suite = structuredClone(options.suite);
	const { tasks, plan } = selectSuite({ ...options, suite });
	const { attemptsPerTask } = plan;
	const results: AttemptResult[] = [];
	const observerErrors: string[] = [];
	// The binding resolves native worker limits for checkpointed runs.
	// In-memory runs need the same preflight before attempting any task.
	if (!checkpoint) runnerSettings(runner, config);
	const binding = checkpoint ? bindRun({ ...options, suite, config }, tasks, plan, checkpoint.runnerId) : undefined;
	const saved = checkpoint && binding ? openCheckpoint(checkpoint, binding.identity, plan, fresh) : undefined;
	const checkStop = () => {
		if (saved && checkpoint?.signal?.aborted) throw new LabInterrupted(saved.progress());
	};
	try {
		if (saved) await checkpoint?.onOpen?.(saved.progress());
		for (const task of tasks) {
			for (let attempt = 1; attempt <= attemptsPerTask; attempt++) {
				checkStop();
				binding?.assertCurrent(task);
				const index = results.length;
				const restored = saved?.restore(index);
				if (restored?.result) {
					results.push(restored.result);
					if (restored.observerError) observerErrors.push(restored.observerError);
					continue;
				}
				const start = Date.now();
				let result: AttemptResult;
				try {
					const observed = await runner(
						structuredClone(task),
						structuredClone(config),
						attempt,
						saved?.taskDigest(task.id),
					);
					if (observed.taskId !== task.id)
						throw new Error(`expected task ${task.id}, received ${observed.taskId}`);
					result = structuredClone(observed);
				} catch (error) {
					if (error instanceof TaskInputChanged) throw error;
					result = {
						taskId: task.id,
						finalState: "failed",
						holdoutPassed: false,
						costUsd: 0,
						wallClockMs: Date.now() - start,
						tokens: 0,
						turns: 0,
						error: error instanceof Error ? error.message : String(error),
					};
				}
				binding?.assertCurrent(task);
				result.attempt = attempt;
				saved?.save(index, result);
				results.push(result);
				// A broken progress sink must neither mutate a verdict nor create a second attempt.
				try {
					await onAttempt?.(structuredClone(result));
				} catch (error) {
					const message = `${task.id} #${attempt}: ${error instanceof Error ? error.message : String(error)}`;
					observerErrors.push(message);
					saved?.save(index, result, message);
				}
			}
		}
		checkStop();
		const { runId, startedAt } = saved?.progress() ?? fresh;
		const run: RunRecord = {
			runId,
			label: suite.name,
			startedAt,
			finishedAt: new Date().toISOString(),
			config,
			...(saved && runId !== fresh.runId ? { recovery: { reused: saved.reused, resumedAt: fresh.startedAt } } : {}),
			...(observerErrors.length ? { observerErrors } : {}),
			variant: variant ?? "default",
			plan,
			attempts: results,
			metrics: computeMetrics(results),
		};
		if (saved) {
			recordedTrials(run);
			writeRunFiles(saved.root, run);
		}
		return run;
	} finally {
		saved?.close();
	}
}

function writeRunFiles(dir: string, run: RunRecord): void {
	atomicWrite(join(dir, "attempts.jsonl"), `${run.attempts.map((attempt) => JSON.stringify(attempt)).join("\n")}\n`);
	atomicWrite(join(dir, "run.json"), JSON.stringify(run, null, 2));
}

/** Writes a run to the lab directory the way the meta-harness reads it back. */
export function saveRun(runsDir: string, run: RunRecord): string {
	if (!/^[a-zA-Z0-9_-]+$/.test(run.runId)) throw new Error("a lab run ID must be a single directory name");
	const dir = join(runsDir, run.runId);
	mkdirSync(runsDir, { recursive: true });
	// Reserve the ID exclusively, then publish run.json last. A reader either
	// sees no record or can open both complete files.
	mkdirSync(dir);
	try {
		writeRunFiles(dir, run);
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
	return dir;
}

/** Cross-check both saved copies of the trials. This detects divergence, not coordinated edits. */
export function loadRun(dir: string): RunRecord | undefined {
	const path = join(dir, "run.json");
	if (!existsSync(path)) return undefined;
	const run = JSON.parse(readFileSync(path, "utf8")) as RunRecord;
	if (
		run?.runId !== basename(resolve(dir)) ||
		typeof run.finishedAt !== "string" ||
		typeof run.label !== "string" ||
		typeof run.variant !== "string" ||
		!Array.isArray(run.attempts) ||
		!run.attempts.length
	)
		throw new Error("invalid run metadata or missing attempts");
	const trace = join(dir, "attempts.jsonl");
	if (!existsSync(trace)) throw new Error(`${run.runId} is missing attempts.jsonl`);
	const rows = readFileSync(trace, "utf8")
		.replace(/\r?\n$/, "")
		.split(/\r?\n/);
	if (rows.length !== run.attempts.length)
		throw new Error(`${run.runId} has mismatched attempt counts in attempts.jsonl`);
	for (const [index, row] of rows.entries()) {
		if (!isDeepStrictEqual(JSON.parse(row), run.attempts[index]))
			throw new Error(`${run.runId} disagrees with attempts.jsonl at line ${index + 1}`);
	}
	if (run.plan) recordedTrials(run);
	else for (const attempt of run.attempts) validateTrial(attempt);
	return { ...run, metrics: computeMetrics(run.attempts) };
}

/** Newest first. To inspect a partial history, supply a handler for unreadable runs. */
export function listRuns(runsDir: string, onInvalid?: (id: string, message: string) => void): RunRecord[] {
	if (!existsSync(runsDir)) return [];
	const runs: RunRecord[] = [];
	for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		try {
			const run = loadRun(join(runsDir, entry.name));
			if (run) runs.push(run);
		} catch (error) {
			if (!onInvalid) throw error;
			const message =
				error instanceof SyntaxError
					? "invalid JSON in saved lab data"
					: error instanceof Error
						? error.message
						: String(error);
			onInvalid(entry.name, message);
		}
	}
	return runs.sort((a, b) => b.finishedAt.localeCompare(a.finishedAt));
}

const usd = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	maximumFractionDigits: 6,
});

export function formatLabCost(amount: number): string {
	if (!Number.isFinite(amount) || amount < 0) return "n/a";
	return amount > 0 && amount < 0.000001 ? "<$0.000001" : usd.format(amount);
}

/** A short text report, for the CLI and for commit messages. */
export function reportRun(run: RunRecord): string {
	const m = computeMetrics(run.attempts);
	const total = run.attempts.reduce((amount, attempt) => amount + attempt.costUsd, 0);
	const claims = run.attempts.filter(claimedPass);
	const falseClaims = claims.filter((attempt) => attempt.holdoutPassed !== true).length;
	const rate = claims.length
		? `${(m.falseCompletionRate * 100).toFixed(1)}% (${falseClaims}/${claims.length})`
		: "n/a (0 claims)";
	const elapsed = m.wallClockMs < 1000 ? `${m.wallClockMs}ms` : `${(m.wallClockMs / 1000).toFixed(1)}s`;
	const lines = [
		`${run.label} (${run.variant}) — ${m.solved}/${m.tasks} solved`,
		`pass@1 ${(m.passAt1 * 100).toFixed(1)}% · best@k ${(m.bestAtK * 100).toFixed(1)}% · false completion ${rate}`,
		`cost/solved ${m.costPerSolved === undefined ? "n/a" : formatLabCost(m.costPerSolved)} · total ${formatLabCost(total)} · ${elapsed} · ${m.tokens} tokens`,
	];
	const replays = run.attempts.filter((attempt) => attempt.evaluation?.kind === "visible-replay");
	if (replays.length) lines.push(`visible replays: ${replays.length} (no independent verdict)`);
	const failures = run.attempts.filter((attempt) => attempt.error !== undefined);
	if (failures.length > 0) lines.push(`runner errors: ${failures.length} (${failures[0].error})`);
	if (run.observerErrors?.length)
		lines.push(`reporting errors: ${run.observerErrors.length} (${run.observerErrors[0]})`);
	return lines.join("\n");
}
