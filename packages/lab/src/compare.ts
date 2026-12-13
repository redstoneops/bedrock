// Compare the same task identities and first attempts. Repetitions change best@k,
// but treating them as distinct tasks would overstate the sample size.
import { isDeepStrictEqual } from "node:util";
import { computeMetrics, formatLabCost, type RunRecord, type SuiteMetrics, type TrialInputs } from "./bench.ts";
import { type Sample, samples } from "./trials.ts";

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
