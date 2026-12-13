// @bedrock/lab: Anvil. The outer loop that proposes harness variants and keeps
// only the ones that win on held-out tasks.
//
// The loop is deliberately boring and auditable: propose -> evaluate on the
// search split -> keep a diverse archive -> promote only after a held-out split
// passes. The proposer is a function, so it can be a human, a script, or a model.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { BedrockConfig } from "@bedrock/protocol";
import { computeMetrics, formatLabCost, type RunRecord } from "./bench.ts";
import { compareRuns } from "./compare.ts";
import { samples } from "./trials.ts";

export interface Variant {
	id: string;
	/** What changed relative to the baseline, in one sentence. */
	description: string;
	config: BedrockConfig;
	/** The policy module or prompt patch under test; opaque to the archive. */
	patch?: Record<string, unknown>;
}

export interface VariantScore {
	variantId: string;
	success: number;
	costPerSolved: number | undefined;
	falseCompletionRate: number;
}

export interface HoldoutScore {
	success: number;
	costPerSolved: number | undefined;
	/** Supply both false completion rates to enforce parity for custom graders. */
	falseCompletionRate?: number;
	/** Identifies a saved promotion run if the evaluator records one. */
	runId?: string;
}

export interface ArchiveEntry {
	variant: Variant;
	score: VariantScore;
	runId: string;
	/** Only the baseline and finalist are measured. `passed` records the threshold alone. */
	holdout?: HoldoutScore & { passed: boolean };
}

export interface EvolveOptions {
	base: Variant;
	/** Search-split tasks, read once before the baseline in a stable order. */
	search: () => Promise<Array<{ id: string }>>;
	/** Evaluates a variant on the search split and returns its run. */
	evaluate: (variant: Variant) => Promise<RunRecord>;
	/** Proposes new variants from the archive. Called once per round. */
	propose: (archive: ArchiveEntry[], round: number) => Promise<Variant[]>;
	/** Evaluates a variant on the held-out split. */
	evaluateHoldout: (variant: Variant) => Promise<HoldoutScore>;
	/** Minimum held-out success to promote. */
	holdoutThreshold: number;
	rounds?: number;
	archiveDir?: string;
}

export interface EvolveResult {
	archive: ArchiveEntry[];
	/** Recommendation for review. The loop never edits defaults. */
	promoted?: ArchiveEntry;
	log: string[];
}

/** Pareto front on success (higher) versus cost per solved task (lower). */
export function paretoFront(entries: ArchiveEntry[]): ArchiveEntry[] {
	return entries.filter((entry) => {
		const dominated = entries.some((other) => {
			if (other === entry) return false;
			const betterSuccess = other.score.success >= entry.score.success;
			const betterCost =
				(entry.score.costPerSolved === undefined && other.score.costPerSolved !== undefined) ||
				(other.score.costPerSolved !== undefined &&
					entry.score.costPerSolved !== undefined &&
					other.score.costPerSolved <= entry.score.costPerSolved);
			const strictlyBetter =
				other.score.success > entry.score.success ||
				(other.score.costPerSolved !== undefined &&
					entry.score.costPerSolved !== undefined &&
					other.score.costPerSolved < entry.score.costPerSolved);
			return betterSuccess && betterCost && strictlyBetter;
		});
		return !dominated;
	});
}

/**
 * Choose one challenger using search data. The held-out split confirms or
 * rejects it against the baseline, without fishing through runners-up.
 */
export async function evolve(options: EvolveOptions): Promise<EvolveResult> {
	const archive: ArchiveEntry[] = [];
	const log: string[] = [];
	const { rounds = 2, holdoutThreshold, archiveDir, evaluate, evaluateHoldout, search, propose } = options;
	if (!Number.isSafeInteger(rounds) || rounds < 0) throw new Error("rounds must be a non-negative integer");
	rate("holdoutThreshold", holdoutThreshold);
	const base = structuredClone(options.base);

	const ids = (await search()).map((task) => task.id);
	if (new Set(ids).size !== ids.length) throw new Error("duplicate search task");
	const baseRun = structuredClone(await evaluate(structuredClone(base)));
	const initial = scoreOf(base.id, baseRun, ids);
	archive.push({ variant: base, runId: baseRun.runId, score: initial });
	if (!baseRun.plan) log.push("Using aggregate scores from an external evaluator. Trial evidence unavailable.");
	log.push(`round 0: baseline success ${(initial.success * 100).toFixed(1)}%`);

	for (let round = 1; round <= rounds; round++) {
		// Both sides of the callback boundary are snapshots. A later round cannot
		// rewrite an earlier score, ID or nested policy object.
		const proposals = structuredClone(await propose(structuredClone(archive), round));
		log.push(`round ${round}: ${proposals.length} proposal(s)`);
		for (const variant of proposals) {
			if (archive.some((entry) => entry.variant.id === variant.id)) continue;
			const run = await evaluate(structuredClone(variant));
			if (archive.some((entry) => entry.runId === run.runId)) throw new Error(`reused search run ${run.runId}`);
			const entry: ArchiveEntry = { variant, runId: run.runId, score: scoreOf(variant.id, run, ids, baseRun) };
			archive.push(entry);
			log.push(
				`  ${variant.id}: success ${(entry.score.success * 100).toFixed(1)}% cost ${entry.score.costPerSolved === undefined ? "n/a" : formatLabCost(entry.score.costPerSolved)}`,
			);
		}
	}

	const baseline = archive[0];
	const ranked = archive
		.filter((entry) => entry.score.falseCompletionRate <= baseline.score.falseCompletionRate)
		.sort(
			(a, b) =>
				b.score.success - a.score.success ||
				(a.score.costPerSolved ?? Infinity) - (b.score.costPerSolved ?? Infinity),
		);
	// Stable sorting keeps the baseline on a tie. Decide before reading either holdout.
	const finalist = ranked[0];
	let promoted: ArchiveEntry | undefined;
	if (finalist === baseline || finalist.score.success === 0) {
		log.push("nothing promoted: no search improvement over baseline");
	} else {
		log.push(`finalist ${finalist.variant.id} selected on search data`);
		const measure = async (entry: ArchiveEntry) => {
			const result = await evaluateHoldout(structuredClone(entry.variant));
			rate("held-out success", result.success);
			validateCost(result.costPerSolved);
			if (result.success > 0 && result.costPerSolved === undefined)
				throw new Error("missing cost for a solved holdout");
			if (result.falseCompletionRate !== undefined)
				rate("held-out false completion rate", result.falseCompletionRate);
			entry.holdout = { ...result, passed: result.success >= holdoutThreshold };
			log.push(
				`${entry.variant.id}: holdout ${(result.success * 100).toFixed(1)}%${entry.holdout.passed ? " (threshold met)" : ""} cost ${result.costPerSolved === undefined ? "n/a" : formatLabCost(result.costPerSolved)}`,
			);
			return entry.holdout;
		};
		const before = await measure(baseline);
		const after = await measure(finalist);
		if ((before.falseCompletionRate === undefined) !== (after.falseCompletionRate === undefined))
			throw new Error("inconsistent held-out false completion reporting");
		if (!after.passed) log.push("nothing promoted: held-out threshold missed");
		else if ((after.falseCompletionRate ?? 0) > (before.falseCompletionRate ?? 0))
			log.push("nothing promoted: more false completions on held-out tasks");
		else if (!dominates(after, before))
			log.push("nothing promoted: held-out success and cost did not improve on baseline");
		else {
			promoted = finalist;
			log.push(`promoted ${finalist.variant.id} for review`);
		}
	}
	if (archiveDir) saveArchive(archiveDir, archive);
	return { archive, promoted, log };
}

function dominates(after: HoldoutScore, before: HoldoutScore): boolean {
	if (after.success === 0 || after.success < before.success) return false;
	if (before.success === 0) return true;
	if (
		after.costPerSolved === undefined ||
		before.costPerSolved === undefined ||
		after.costPerSolved > before.costPerSolved
	)
		return false;
	return after.success > before.success || after.costPerSolved < before.costPerSolved;
}

function rate(name: string, value: number): void {
	if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error(`${name} must be between 0 and 1`);
}

function validateCost(value: number | undefined): void {
	if (value !== undefined && (!Number.isFinite(value) || value < 0)) throw new Error("invalid cost per solved task");
}

function scoreOf(variantId: string, run: RunRecord, ids: string[], baseline?: RunRecord): VariantScore {
	// A legacy external grader may return aggregates. Never mix that evidence
	// with recorded trials or let missing attempts silently downgrade a run.
	if (baseline && Boolean(baseline.plan) !== Boolean(run.plan))
		throw new Error("cannot mix external summaries and recorded search trials");
	if (!run.plan && run.attempts.length) throw new Error("search trials require a recorded plan");
	if (run.plan) {
		if (run.plan.reserved.length || !isDeepStrictEqual(run.plan.tasks, ids))
			throw new Error("search tasks must match the declared split and exclude reserved tasks");
		if (baseline && baseline.plan?.attemptsPerTask !== run.plan.attemptsPerTask)
			throw new Error("different search attempt counts");
		const local = run.attempts.some((a) => a.inputs !== undefined);
		if (baseline && (local || baseline.attempts.some((a) => a.inputs !== undefined))) compareRuns(baseline, run);
		else if (local) samples(run);
		else samples(run, true);
	}
	const metrics = run.plan ? computeMetrics(run.attempts) : run.metrics;
	rate("search success", metrics.bestAtK);
	rate("false completion rate", metrics.falseCompletionRate);
	validateCost(metrics.costPerSolved);
	if (metrics.bestAtK > 0 && metrics.costPerSolved === undefined)
		throw new Error("missing cost for solved search tasks");
	return {
		variantId,
		success: metrics.bestAtK,
		costPerSolved: metrics.costPerSolved,
		falseCompletionRate: metrics.falseCompletionRate,
	};
}

export function saveArchive(dir: string, archive: ArchiveEntry[]): string {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "archive.json");
	writeFileSync(path, JSON.stringify(archive, null, 2), "utf8");
	return path;
}

export function loadArchive(dir: string): ArchiveEntry[] {
	const path = join(dir, "archive.json");
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as ArchiveEntry[]) : [];
}
