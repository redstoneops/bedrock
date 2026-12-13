// Replay a pre-recorded search offline. Promotion evidence is opened only after
// the search has selected a single challenger. This never changes defaults.
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { computeMetrics, loadRun, type RunRecord, type TrialInputs } from "./bench.ts";
import { compareRuns } from "./compare.ts";
import { type EvolveResult, evolve, type Variant } from "./evolve.ts";
import { samples } from "./trials.ts";

export interface ReplayVariant {
	id: string;
	search: string;
	/** Only required for the baseline and chosen finalist. */
	promotion?: string;
}

export interface ReplayPlan {
	holdoutThreshold: number;
	base: ReplayVariant;
	rounds: ReplayVariant[][];
}

function checkRunId(id: string): void {
	if (typeof id !== "string" || !/^run_[a-zA-Z0-9_-]+$/.test(id)) throw new Error(`expected a lab run ID, got ${id}`);
}

export function loadRunById(runsDir: string, id: string): RunRecord {
	checkRunId(id);
	const record = loadRun(join(runsDir, id));
	if (!record || record.runId !== id) throw new Error(`cannot find run ${id} in this project`);
	return record;
}

function variants(plan: ReplayPlan): ReplayVariant[] {
	if (
		!Array.isArray(plan?.rounds) ||
		!plan.rounds.length ||
		!plan.rounds.every((round) => Array.isArray(round) && round.length)
	)
		throw new Error("provide at least one replay round of candidates");
	if (!Number.isFinite(plan.holdoutThreshold) || plan.holdoutThreshold < 0 || plan.holdoutThreshold > 1)
		throw new Error("holdoutThreshold must be between 0 and 1");
	const entries = [plan.base, ...plan.rounds.flat()];
	const ids = new Set<string>();
	const runs = new Set<string>();
	for (const entry of entries) {
		if (typeof entry?.id !== "string" || !entry.id.trim() || ids.has(entry.id))
			throw new Error("each replay variant needs a distinct ID");
		ids.add(entry.id);
		for (const run of entry.promotion === undefined ? [entry.search] : [entry.search, entry.promotion]) {
			checkRunId(run);
			if (runs.has(run)) throw new Error(`reused run ${run} in replay`);
			runs.add(run);
		}
	}
	return entries;
}

// maxUsd can vary by fixture. The user's overall budget stays in config.
function workerSettings({ taskDigest: _task, maxUsd: _cap, ...worker }: TrialInputs) {
	return worker;
}

function policy(run: RunRecord) {
	if (!run.config?.roles || !run.config.loop || !run.config.budget || typeof run.variant !== "string")
		throw new Error(`${run.runId} lacks recorded configuration`);
	const { stateDir: _dir, ...config } = run.config;
	const groups = samples(run);
	const worker = workerSettings(run.attempts[0].inputs!);
	for (const group of groups.values()) {
		for (const a of group) {
			if (a.inputs.workerModels.length !== 1 || !isDeepStrictEqual(worker, workerSettings(a.inputs)))
				throw new Error(`${run.runId} changed worker settings within the run`);
		}
	}
	return { config, worker, runtime: run.plan!.runtime, attempts: run.plan!.attemptsPerTask, variant: run.variant };
}

/** Evaluate a JSON plan against saved lab trials. No provider or task commands run. */
export async function replayEvolution(input: ReplayPlan, runsDir: string): Promise<EvolveResult> {
	const plan = structuredClone(input);
	const trials = new Map(
		variants(plan).map((entry) => {
			const run = loadRunById(runsDir, entry.search);
			return [entry.id, { entry, run, policy: policy(run) }];
		}),
	);
	const baseline = trials.get(plan.base.id)!;
	const searchIds = baseline.run.plan!.tasks;
	const variant = (entry: ReplayVariant): Variant => {
		const { run, policy } = trials.get(entry.id)!;
		if (policy.runtime !== baseline.policy.runtime) throw new Error("different runtimes across search runs");
		return { id: entry.id, description: `Replay ${entry.search}`, config: run.config };
	};
	let heldBase: RunRecord | undefined;
	const result = await evolve({
		base: variant(plan.base),
		rounds: plan.rounds.length,
		holdoutThreshold: plan.holdoutThreshold,
		search: async () => searchIds.map((id) => ({ id })),
		propose: async (_, round) => plan.rounds[round - 1].map(variant),
		evaluate: async (v) => trials.get(v.id)!.run,
		evaluateHoldout: async (v) => {
			const trial = trials.get(v.id)!;
			if (!trial.entry.promotion) throw new Error(`missing promotion run for ${v.id}`);
			const run = loadRunById(runsDir, trial.entry.promotion);
			if (!isDeepStrictEqual(policy(run), trial.policy))
				throw new Error(`${v.id} changed settings between search and promotion`);
			const { tasks, reserved } = run.plan!;
			if (tasks.length !== reserved.length || tasks.some((id) => searchIds.includes(id)))
				throw new Error(`${run.runId} must contain only reserved tasks disjoint from search`);
			if (heldBase) compareRuns(heldBase, run);
			else heldBase = run;
			const { bestAtK, costPerSolved, falseCompletionRate } = computeMetrics(run.attempts);
			return { success: bestAtK, costPerSolved, falseCompletionRate, runId: run.runId };
		},
	});
	result.log.unshift("Offline replay. Defaults unchanged.");
	return result;
}
