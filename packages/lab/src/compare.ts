// Compare the same task identities and first attempts. Repetitions change best@k,
// but treating them as distinct tasks would overstate the sample size.
import { isDeepStrictEqual } from "node:util";
import {
	type AttemptResult,
	computeMetrics,
	formatLabCost,
	type RunRecord,
	type SuiteMetrics,
	type TrialInputs,
} from "./bench.ts";

interface Sample extends AttemptResult {
	inputs: TrialInputs;
}

interface CostedMetrics extends SuiteMetrics {
	totalUsd: number;
	claims: number;
	falseClaims: number;
}

export interface PairedReport {
	tasks: number;
	attemptsPerTask: number;
	gains: string[];
	regressions: string[];
	bothSolved: string[];
	bothUnsolved: string[];
	changedSettings: string[];
	baseline: CostedMetrics;
	candidate: CostedMetrics;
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

function samples(run: RunRecord): Map<string, Sample[]> {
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
	const groups = new Map<string, Sample[]>(plan.tasks.map((id) => [id, []]));
	if (groups.size !== plan.tasks.length || new Set(plan.reserved).size !== plan.reserved.length)
		throw new Error(`${run.runId} has duplicate tasks`);
	for (const a of run.attempts) {
		const group = groups.get(a.taskId);
		if (!group) throw new Error(`${run.runId} contains unexpected task ${a.taskId}`);
		if (a.attempt !== group.length + 1) throw new Error(`${a.taskId} has missing or reordered attempts`);
		if (a.error !== undefined) throw new Error(`${a.taskId} has a runner error`);
		if (!a.inputs || !/^[a-f0-9]{64}$/.test(a.inputs.taskDigest)) throw new Error(`${a.taskId} lacks a task digest`);
		if (!validInputs(a.inputs)) throw new Error(`${a.taskId} has invalid worker settings`);
		if (!["passed", "partial", "failed", "unverified", "cancelled", "exhausted"].includes(a.finalState))
			throw new Error(`${a.taskId} has an invalid final state`);
		if (
			a.evaluation?.kind !== "holdout" ||
			typeof a.holdoutPassed !== "boolean" ||
			a.evaluation.passed !== a.holdoutPassed
		)
			throw new Error(`${a.taskId} lacks a consistent independent verdict`);
		if (![a.costUsd, a.tokens, a.wallClockMs, a.turns].every((value) => Number.isFinite(value) && value >= 0))
			throw new Error(`${a.taskId} has invalid resource measurements`);
		group.push({ ...a, inputs: a.inputs });
	}
	for (const [id, group] of groups)
		if (group.length !== plan.attemptsPerTask)
			throw new Error(`${id} has ${group.length} attempts, expected ${plan.attemptsPerTask}`);
	return groups;
}

function totals(run: RunRecord): CostedMetrics {
	return {
		...computeMetrics(run.attempts),
		claims: run.attempts.filter((a) => a.finalState === "passed").length,
		falseClaims: run.attempts.filter((a) => a.finalState === "passed" && !a.holdoutPassed).length,
		totalUsd: run.attempts.reduce((sum, a) => sum + a.costUsd, 0),
	};
}

function solved(a: Sample): boolean {
	return a.finalState === "passed" && a.holdoutPassed;
}

export function compareRuns(baseline: RunRecord, candidate: RunRecord): PairedReport {
	if (baseline.runId === candidate.runId) throw new Error("choose two different runs");
	const before = samples(baseline);
	const after = samples(candidate);
	if (
		before.size !== after.size ||
		!isDeepStrictEqual(new Set(baseline.plan?.reserved), new Set(candidate.plan?.reserved))
	)
		throw new Error("different task selections or promotion splits");
	const settings = new Set<string>();
	if (baseline.plan?.runtime !== candidate.plan?.runtime) settings.add("runtime");
	for (const key of [
		"budget",
		"loop",
		"roles",
		"permissions",
		"network",
		"isolation",
		"edits",
		"web",
		"memory",
		"containerImage",
	] as const)
		if (!isDeepStrictEqual(baseline.config[key], candidate.config[key])) settings.add(key);
	const report: PairedReport = {
		tasks: before.size,
		attemptsPerTask: baseline.plan!.attemptsPerTask,
		gains: [],
		regressions: [],
		bothSolved: [],
		bothUnsolved: [],
		changedSettings: [],
		baseline: totals(baseline),
		candidate: totals(candidate),
	};
	for (const [id, a] of before) {
		const b = after.get(id);
		if (!b) throw new Error(`missing task ${id}`);
		if (a.length !== b.length) throw new Error(`different attempt counts for ${id}`);
		const reference = a[0].inputs;
		for (const sample of [...a, ...b]) {
			if (reference.taskDigest !== sample.inputs.taskDigest) throw new Error(`different task inputs for ${id}`);
			for (const key of new Set([...Object.keys(reference), ...Object.keys(sample.inputs)] as (keyof TrialInputs)[]))
				if (!isDeepStrictEqual(reference[key], sample.inputs[key])) settings.add(key);
		}
		const wasSolved = solved(a[0]);
		const nowSolved = solved(b[0]);
		if (wasSolved && nowSolved) report.bothSolved.push(id);
		else if (wasSolved) report.regressions.push(id);
		else if (nowSolved) report.gains.push(id);
		else report.bothUnsolved.push(id);
	}
	report.changedSettings = [...settings].sort();
	return report;
}

export function reportComparison(report: PairedReport): string {
	const { baseline: a, candidate: b } = report;
	const pair = (m: CostedMetrics) =>
		`${(m.passAt1 * 100).toFixed(1)}% pass@1 · ${m.solved}/${m.tasks} best@${report.attemptsPerTask} · ${m.claims ? `${m.falseClaims}/${m.claims}` : "n/a"} false completion · ${formatLabCost(m.totalUsd)} · ${m.tokens} tokens · ${m.wallClockMs}ms`;
	return [
		`First attempts · paired tasks ${report.tasks} · gains ${report.gains.length} · regressions ${report.regressions.length}`,
		`Solved in both ${report.bothSolved.length} · unresolved in both ${report.bothUnsolved.length}`,
		...(report.gains.length ? [`Gained  ${report.gains.join(", ")}`] : []),
		...(report.regressions.length ? [`Lost    ${report.regressions.join(", ")}`] : []),
		`Before  ${pair(a)}`,
		`After   ${pair(b)}`,
		...(report.changedSettings.length ? [`Settings vary  ${report.changedSettings.join(", ")}`] : []),
		"Descriptive comparison only. Check settings and repeat before attributing a change.",
	].join("\n");
}
