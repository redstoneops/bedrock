// @bedrock/verify: choosing among passing candidates, and computing the final state.

import type { Ai } from "@bedrock/ai";
import {
	type CandidateView,
	type FinalState,
	type Gate,
	type GateResult,
	type Id,
	isPassing,
	type SelectionStrategy,
} from "@bedrock/protocol";

export interface SelectionResult {
	winner?: CandidateView;
	rationale: string;
	rootCauseGroup?: string[];
	ranking: Id<"worker">[];
}

function normalizeDiffFingerprint(diff: string | undefined): string {
	if (!diff) return "";
	return diff
		.split("\n")
		.filter(
			(line) => (line.startsWith("+") || line.startsWith("-")) && !line.startsWith("+++") && !line.startsWith("---"),
		)
		.map((line) => line.trimEnd())
		.join("\n");
}

function buildConsensusGroups(candidates: CandidateView[]): Map<Id<"worker">, Id<"worker">[]> {
	const buckets = new Map<string, Id<"worker">[]>();
	for (const candidate of candidates) {
		const fp = normalizeDiffFingerprint(candidate.diff) || candidate.workerId;
		const group = buckets.get(fp) ?? [];
		group.push(candidate.workerId);
		buckets.set(fp, group);
	}
	const byWorker = new Map<Id<"worker">, Id<"worker">[]>();
	for (const group of buckets.values()) {
		for (const id of group) byWorker.set(id, group);
	}
	return byWorker;
}

/**
 * Recursive Tournament Voting: groups equivalent passing patches by consensus,
 * compares candidates on real diffs + gate/rubric scores with a model judge,
 * and breaks ties deterministically. Falls back cleanly when no judge exists.
 */
export class TournamentSelection implements SelectionStrategy {
	#ai?: Ai;

	constructor(ai?: Ai) {
		this.#ai = ai;
	}

	async select(candidates: CandidateView[], gate: Gate): Promise<SelectionResult> {
		const eligible = candidates.filter(
			(candidate) => candidate.missionId === gate.missionId && isPassing(candidate.gate, gate, candidate.treeHash),
		);
		if (eligible.length === 0) return { rationale: "no candidate passed the gate", ranking: [] };
		if (eligible.length === 1)
			return {
				winner: eligible[0],
				rationale: "the only candidate that passed",
				rootCauseGroup: [eligible[0].workerId],
				ranking: [eligible[0].workerId],
			};

		const groups = buildConsensusGroups(eligible);
		const deterministic = [...eligible].sort((a, b) => {
			const byGate = b.gate.passRatio - a.gate.passRatio;
			if (byGate !== 0) return byGate;
			const byRubric = (b.rubricScore ?? 0) - (a.rubricScore ?? 0);
			if (byRubric !== 0) return byRubric;
			const byConsensus = (groups.get(b.workerId)?.length ?? 1) - (groups.get(a.workerId)?.length ?? 1);
			if (byConsensus !== 0) return byConsensus;
			return a.diffStat.additions + a.diffStat.deletions - (b.diffStat.additions + b.diffStat.deletions);
		});
		if (!this.#ai) {
			const winner = deterministic[0];
			return {
				winner,
				rationale: "ranked by gate pass ratio, rubric score, patch consensus, then diff size",
				rootCauseGroup: groups.get(winner.workerId),
				ranking: deterministic.map((candidate) => candidate.workerId),
			};
		}

		const summaries = eligible
			.map((candidate, index) => {
				const consensus = groups.get(candidate.workerId)?.length ?? 1;
				const rubric =
					candidate.rubricScore !== undefined ? ` · rubric ${Math.round(candidate.rubricScore * 100)}%` : "";
				const diffSnippet = candidate.diff
					? `\nDiff:\n${candidate.diff.slice(0, 3_500)}${candidate.diff.length > 3_500 ? "\n… (truncated)" : ""}`
					: "";
				return `Candidate ${index + 1} (${candidate.workerId})\nSummary: ${candidate.summary}\nDiffstat: ${candidate.diffStat.files} files, +${candidate.diffStat.additions} -${candidate.diffStat.deletions} · consensus ${consensus}/${eligible.length}\nGate: ${Math.round(candidate.gate.passRatio * 100)}% (${candidate.gate.visible.length} visible, ${candidate.gate.holdout.length} holdout)${rubric}${diffSnippet}`;
			})
			.join("\n\n---\n\n");
		const prompt = `Several candidates passed the gate for the same task.\n\n${summaries}\n\nCompare the actual diffs (not claims). Which single candidate is most likely correct, free of edge-case bugs or hacks, smallest in blast radius, and easiest to review? Answer with JSON {"winner": <number>, "rationale": "..."} and no other text.`;
		try {
			const answer = await this.#ai.call("judge", prompt, {
				system:
					"You compare candidate solutions by actual code diffs and verification evidence, never by confidence.",
			});
			const parsed = JSON.parse(answer.text.slice(answer.text.indexOf("{"), answer.text.lastIndexOf("}") + 1)) as {
				winner?: number;
				rationale?: string;
			};
			if (typeof parsed.winner !== "number" || !Number.isInteger(parsed.winner) || !eligible[parsed.winner - 1])
				throw new Error("judge did not select an eligible candidate");
			const winner = eligible[parsed.winner - 1];
			return {
				winner,
				rationale: parsed.rationale ?? "judge selected a candidate",
				rootCauseGroup: groups.get(winner.workerId),
				ranking: [
					winner.workerId,
					...eligible.filter((candidate) => candidate !== winner).map((candidate) => candidate.workerId),
				],
			};
		} catch {
			const winner = deterministic[0];
			return {
				winner,
				rationale: "judge unavailable; ranked by gate pass ratio, rubric score, consensus and diff size",
				rootCauseGroup: groups.get(winner.workerId),
				ranking: deterministic.map((candidate) => candidate.workerId),
			};
		}
	}
}

/** The harness's verdict. Never taken from model text. */
export function computeFinalState(
	results: GateResult[],
	options: { gate?: Gate; treeHash?: string; cancelled?: boolean; exhausted?: boolean; deliveryFailed?: boolean } = {},
): FinalState {
	if (options.cancelled) return "cancelled";
	if (options.deliveryFailed) return "unverified";
	const ran = (result: GateResult) => result.visible.length + result.holdout.length > 0;
	const { gate, treeHash } = options;
	if (gate && results.some((result) => isPassing(result, gate, treeHash))) return "passed";
	if (results.length > 0 && results.every((result) => !ran(result))) return "unverified";
	if (results.some((result) => result.passed || result.unverifiedReason || !result.integrity.clean))
		return "unverified";
	const best = results.reduce((max, result) => Math.max(max, result.passRatio), 0);
	if (options.exhausted) return "exhausted";
	if (best > 0) return "partial";
	return "failed";
}

/** A short, honest sentence for the proof of work. */
export function explainFinalState(state: FinalState, results: GateResult[]): string {
	const best = results.reduce<GateResult | undefined>(
		(max, result) => (!max || result.passRatio > max.passRatio ? result : max),
		undefined,
	);
	const ratio = best ? `${Math.round(best.passRatio * 100)}% of checks passed` : "no checks ran";
	switch (state) {
		case "passed":
			return "The gate passed on the recorded tree with no blocking integrity findings.";
		case "partial":
			return `Progress was real but incomplete: ${ratio} on the best tree. See the failing checks for what remains.`;
		case "failed":
			return "No candidate passed the gate. The failures are recorded with their output.";
		case "unverified":
			if (best?.unverifiedReason) return best.unverifiedReason;
			return best && best.visible.length + best.holdout.length === 0
				? "No check ran, so nothing was verified. Give the mission a gate (--gate) or let Bedrock draft one."
				: "The solution could not be verified (integrity findings or verifier unavailability). Treat it as unproven.";
		case "cancelled":
			return "The mission was cancelled before verification completed.";
		case "exhausted":
			return `The budget ran out with the best attempt at ${ratio}. Nothing is claimed as done.`;
	}
}
