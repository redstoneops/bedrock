import type { AttemptResult, RunRecord, TrialInputs } from "./bench.ts";

export interface Sample extends AttemptResult {
	inputs: TrialInputs;
}

export class TaskInputChanged extends Error {
	override name = "TaskInputChanged";
	constructor(id: string) {
		super(
			`${id}: initial task inputs changed across repeats. Restore the original setup inputs or start a fresh run.`,
		);
	}
}

function validInputs(inputs: TrialInputs): boolean {
	return (
		Array.isArray(inputs.workerModels) &&
		inputs.workerModels.length > 0 &&
		inputs.workerModels.every((model) => typeof model === "string" && model.trim().length > 0) &&
		[inputs.turnCap, inputs.parallel, inputs.maxAttempts].every((v) => Number.isSafeInteger(v) && v > 0) &&
		(inputs.maxUsd === undefined || (Number.isFinite(inputs.maxUsd) && inputs.maxUsd >= 0)) &&
		typeof inputs.pinnedModel === "boolean" &&
		typeof inputs.modelPlanning === "boolean"
	);
}

export function validateInputs(a: AttemptResult): void {
	if (!a.inputs || !/^[a-f0-9]{64}$/.test(a.inputs.taskDigest)) throw new Error(`${a.taskId} lacks a task digest`);
	if (!validInputs(a.inputs)) throw new Error(`${a.taskId} has invalid worker settings`);
}

export function validateTrial(a: AttemptResult): void {
	if (typeof a?.taskId !== "string" || !a.taskId.trim()) throw new Error("invalid attempt task ID");
	if (!["passed", "partial", "failed", "unverified", "cancelled", "exhausted"].includes(a.finalState))
		throw new Error(`${a.taskId} has an invalid final state`);
	if (
		typeof a.holdoutPassed !== "boolean" ||
		(a.evaluation !== undefined &&
			!(
				(a.evaluation?.kind === "holdout" && a.evaluation.passed === a.holdoutPassed) ||
				(a.evaluation?.kind === "visible-replay" && !a.holdoutPassed && typeof a.evaluation.passed === "boolean")
			))
	)
		throw new Error(`${a.taskId} lacks a consistent independent verdict`);
	if (![a.costUsd, a.tokens, a.wallClockMs, a.turns].every((value) => Number.isFinite(value) && value >= 0))
		throw new Error(`${a.taskId} has invalid resource measurements`);
}

/** Validate the recorded denominator while preserving runner errors and visible replays for inspection. */
export function recordedTrials(run: RunRecord): Map<string, AttemptResult[]> {
	const plan = run.plan;
	if (
		!Array.isArray(plan?.tasks) ||
		!plan.tasks.length ||
		!plan.tasks.every((id) => typeof id === "string" && id.trim().length > 0) ||
		!Array.isArray(plan.reserved) ||
		!plan.reserved.every((id) => plan.tasks.includes(id)) ||
		typeof plan.runtime !== "string" ||
		!plan.runtime ||
		!Number.isSafeInteger(plan.attemptsPerTask) ||
		plan.attemptsPerTask < 1
	)
		throw new Error(`${run.runId} lacks a complete run plan. Rerun with the current lab.`);
	const groups = new Map<string, AttemptResult[]>(plan.tasks.map((id) => [id, []]));
	if (groups.size !== plan.tasks.length || new Set(plan.reserved).size !== plan.reserved.length)
		throw new Error(`${run.runId} has duplicate tasks`);
	for (const a of run.attempts) {
		validateTrial(a);
		const group = groups.get(a.taskId);
		if (!group) throw new Error(`${run.runId} contains unexpected task ${a.taskId}`);
		if (a.attempt !== group.length + 1) throw new Error(`${a.taskId} has missing or reordered attempts`);
		group.push(a);
	}
	for (const [id, group] of groups)
		if (group.length !== plan.attemptsPerTask)
			throw new Error(`${id} has ${group.length} attempts, expected ${plan.attemptsPerTask}`);
	return groups;
}

/** Custom SDK evaluators can supply a boolean verdict without the local worker envelope. */
export function samples(run: RunRecord): Map<string, Sample[]>;
export function samples(run: RunRecord, external: true): Map<string, AttemptResult[]>;
export function samples(run: RunRecord, external = false): Map<string, AttemptResult[]> {
	const groups = recordedTrials(run);
	for (const a of run.attempts) {
		if (a.error !== undefined) throw new Error(`${a.taskId} has a runner error`);
		if (!external || a.inputs) validateInputs(a);
		if ((!external || a.evaluation !== undefined) && a.evaluation?.kind !== "holdout")
			throw new Error(`${a.taskId} lacks a consistent independent verdict`);
	}
	return groups;
}
