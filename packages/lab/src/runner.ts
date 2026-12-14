// @bedrock/lab: running a benchmark task as a real mission, then judging it independently.
//
// The mission never sees the task's holdout commands. After it ends, the
// evaluator runs them itself on the final workspace. A mission that reports
// PASSED while the holdout fails is a false completion, the metric Bedrock
// exists to drive toward zero.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ai } from "@bedrock/ai";
import { ArtifactStore } from "@bedrock/context";
import { runMission } from "@bedrock/core";
import { Ledger } from "@bedrock/ledger";
import { type BedrockConfig, createId, type Mission } from "@bedrock/protocol";
import { Sandbox } from "@bedrock/sandbox";
import type { AttemptResult, BenchTask, TaskRunner } from "./bench.ts";
import { describeRunner } from "./identity.ts";
import { TaskInputChanged } from "./trials.ts";

export interface MissionRunnerOptions {
	/** A fresh Ai per attempt, so costs are attributed per task. */
	makeAi: (config: BedrockConfig) => Ai;
	/** Keep task workspaces for inspection instead of deleting them. */
	keep?: boolean;
	maxAttempts?: number;
	turnCap?: number;
	/** Harness features, so the lab measures the same configuration users run. */
	features?: Pick<
		Parameters<typeof runMission>[0],
		| "modelPlanning"
		| "pinnedModel"
		| "advisor"
		| "redTeam"
		| "web"
		| "milestones"
		| "draftGate"
		| "guardFinish"
		| "edits"
	>;
	/** Called with each mission event, for progress output. */
	onEvent?: Parameters<typeof runMission>[0]["onEvent"];
}

/** Validate the requested counts before setup or any model calls. */
export function resolveLabLimits(
	config: BedrockConfig,
	options: Pick<MissionRunnerOptions, "turnCap" | "maxAttempts"> & { attempts?: number } = {},
) {
	const attempts = options.attempts ?? 1;
	// Benchmarks retain a fixed control even when interactive missions have no cap.
	const turnCap = options.turnCap ?? config.loop.workerTurnCap ?? 120;
	const maxAttempts = options.maxAttempts ?? 3;
	const parallel = config.loop.maxParallelWorkers;
	for (const [flag, value] of Object.entries({ attempts, turns: turnCap, "max-attempts": maxAttempts, parallel })) {
		if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`--${flag} expects a positive integer`);
	}
	return { attempts, turnCap, maxAttempts, parallel };
}

/** An empty evaluator supplies no evidence, even though an empty shell command exits 0. */
export function runHoldout(workspace: string, commands: string[]): boolean {
	if (!commands.length || commands.some((command) => !command.trim())) return false;
	return commands.every(
		(command) =>
			spawnSync("bash", ["-o", "pipefail", "-lc", command], { cwd: workspace, timeout: 600_000, stdio: "ignore" })
				.status === 0,
	);
}

/** The evaluator script must never enter the initial commit, including through old fixture history. */
function stageFixture(workspace: string, fixture: string): Buffer | undefined {
	const script = join(fixture, "holdout.js");
	const source = lstatSync(script, { throwIfNoEntry: false });
	if (source && !source.isFile()) throw new Error("fixture holdout.js must be a regular file");
	const evaluator = source ? readFileSync(script) : undefined;
	const reserved = new Set([join(workspace, ".git"), join(workspace, "holdout.js")]);
	cpSync(fixture, workspace, { recursive: true, filter: (_, destination) => !reserved.has(destination) });
	return evaluator;
}

function evaluate(workspace: string, commands: string[], evaluator?: Buffer): boolean {
	if (!evaluator) return runHoldout(workspace, commands);
	const script = join(workspace, "holdout.js");
	try {
		// A candidate that claims the reserved path cannot supply or redirect its own evaluator.
		writeFileSync(script, evaluator, { flag: "wx" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
	try {
		return runHoldout(workspace, commands);
	} finally {
		rmSync(script, { force: true });
	}
}

// The project scout emits "npm run test", even when the user writes "npm test".
function checkKey(command: string): string {
	const value = command.trim();
	return /^npm[ \t]+(?:test|tst|t|(?:run|run-script)[ \t]+test)$/.test(value) ? "npm test" : value;
}

/** Use the initial tracked tree, not the ephemeral commit timestamp or fixture path. */
export function taskDigest(task: BenchTask, tree: string, evaluator?: Buffer): string {
	const contract = {
		id: task.id,
		goal: task.goal,
		setup: task.setup,
		gate: task.gate,
		holdout: task.holdout,
		tree,
		evaluator: evaluator === undefined ? undefined : createHash("sha256").update(evaluator).digest("hex"),
	};
	return createHash("sha256").update(JSON.stringify(contract)).digest("hex");
}

/** A TaskRunner that executes local-fixture tasks as full missions. */
export function createMissionRunner(options: MissionRunnerOptions): TaskRunner {
	const run: TaskRunner = async (task, config, _attempt, expectedTaskDigest): Promise<AttemptResult> => {
		if (task.source?.kind === "terminal-bench") {
			throw new Error(
				`${task.id}: Terminal-Bench tasks run inside their Docker image; use the container isolation mode`,
			);
		}
		const { turnCap, maxAttempts, parallel: maxParallel } = resolveLabLimits(config, options);
		const workspace = mkdtempSync(join(tmpdir(), `bedrock-lab-${task.id}-`));
		const worktrees = mkdtempSync(join(tmpdir(), "bedrock-lab-wt-"));
		const ledger = new Ledger({ path: ":memory:" });
		try {
			const evaluator = task.fixture ? stageFixture(workspace, task.fixture) : undefined;
			if (task.setup)
				execFileSync("bash", ["-o", "pipefail", "-lc", task.setup], { cwd: workspace, stdio: "ignore" });
			for (const args of [
				["init", "-q"],
				["add", "-A"],
				["-c", "user.email=lab@bedrock", "-c", "user.name=lab", "commit", "-qm", "task", "--allow-empty"],
			]) {
				execFileSync("git", args, { cwd: workspace });
			}
			const budget = { wallClockMs: 4 * 60 * 60 * 1000, ...config.budget };
			if (task.maxUsd !== undefined) budget.usd = Math.min(task.maxUsd, budget.usd ?? task.maxUsd);
			const [head, tree] = execFileSync("git", ["rev-parse", "HEAD", "HEAD^{tree}"], {
				cwd: workspace,
				encoding: "utf8",
			})
				.trim()
				.split("\n");
			// A stable command can consume changing inputs. Compare the realized
			// tree before constructing the worker or charging for a model call.
			const digest = taskDigest(task, tree, evaluator);
			if (expectedTaskDigest !== undefined && digest !== expectedTaskDigest) throw new TaskInputChanged(task.id);
			const ai = options.makeAi({ ...config, budget: { ...budget } });
			const { model } = ai.resolve("worker");
			const workerModels = new Set([`${model.provider}/${model.id}`]);
			const mission: Mission = {
				id: createId("mission"),
				spec: {
					goal: task.goal,
					mode: "run",
					budget,
					isolation: "worktree",
					gateCommands: task.gate,
				},
				status: "running",
				phase: "bootstrap",
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				workspace,
				baseTree: tree,
				baseCommit: head,
			};
			const started = Date.now();
			const result = await runMission({
				mission,
				ai,
				sandbox: new Sandbox({ workspace, preset: "yolo", autonomous: true }),
				artifacts: new ArtifactStore({ kind: "memory" }),
				ledger,
				worktreeRoot: worktrees,
				maxAttempts,
				maxParallel,
				turnCap,
				onModel: (ref) => workerModels.add(ref),
				onEvent: options.onEvent,
				...options.features,
				strictGate: true,
			});
			const visible = new Set(
				result.gate.checks
					.filter((check) => check.visibility === "visible")
					.map((check) => checkKey(check.command)),
			);
			const independent = task.holdout?.some((command) => !visible.has(checkKey(command))) === true;
			const passed = evaluate(workspace, task.holdout ?? task.gate, independent ? evaluator : undefined);
			return {
				taskId: task.id,
				inputs: {
					taskDigest: digest,
					workerModels: [...workerModels],
					maxAttempts,
					parallel: maxParallel,
					turnCap,
					maxUsd: budget.usd,
					modelPlanning: Boolean(options.features?.modelPlanning),
					pinnedModel: Boolean(options.features?.pinnedModel),
				},
				finalState: result.finalState,
				holdoutPassed: independent && passed,
				evaluation: { kind: independent ? "holdout" : "visible-replay", passed },
				costUsd: result.proof.cost.usd,
				wallClockMs: Date.now() - started,
				tokens: result.proof.cost.tokens,
				turns: result.turns,
				gate: result.winner?.gate ?? result.results.at(-1),
			};
		} finally {
			ledger.close();
			rmSync(worktrees, { recursive: true, force: true });
			if (!options.keep) rmSync(workspace, { recursive: true, force: true });
		}
	};
	describeRunner(run, (config) => {
		const { web, ...features } = options.features ?? {};
		const { turnCap, maxAttempts, parallel } = resolveLabLimits(config, options);
		return {
			features,
			web: web ? { search: web.search, hosts: web.hosts, brave: Boolean(web.braveKey) } : undefined,
			turnCap,
			maxAttempts,
			parallel,
			makeAi: Function.prototype.toString.call(options.makeAi),
		};
	});
	return run;
}
