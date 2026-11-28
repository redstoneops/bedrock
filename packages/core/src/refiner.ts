// @bedrock/core: Parallel-Distill-Refine (PDR) refiner.
//
// Distills failed parallel candidates into one compact RefineBrief for the next
// round: exact failing-check tails (never leaking holdout names), ruled-out
// hypotheses/approaches, established facts, complementary branch insights, and
// concrete next steps. Uses a model when available and degrades cleanly to
// deterministic extraction from check outputs and the ledger.

import type { Ai } from "@bedrock/ai";
import type { CandidateView, Gate, LedgerEntry, RefineBrief, Refiner, Timestamp } from "@bedrock/protocol";

const DISTILL_PROMPT = `You distill failed attempts from a software or research round into a sharp briefing for the next round.
Study what each candidate changed, which checks passed vs failed, and why.
Identify:
1. ruledOut: concrete mechanisms or assumptions that failed (cite files/symbols/checks; max 6).
2. useful: verified facts, partial invariants, or complementary strengths across candidates (e.g. "candidate A passes X while candidate B passes Y"; max 6).
3. nextSteps: concrete, testable next experiments or synthesis steps (never say "give up" or "stop"; max 5).
Never mention hidden holdout check names if any appear; refer to them only as "a holdout check".
Answer with JSON only: {"ruledOut":["..."],"useful":["..."],"nextSteps":["..."]}`;

/** Extracts the most informative error lines from a check run without leaking huge logs. */
export function compactFailureReason(reason: string | undefined, status: string, head?: string, tail?: string): string {
	const raw = (tail || head || "").trim();
	if (!raw) return reason ?? status;
	const lines = raw
		.split("\n")
		.map((line) => line.trimEnd())
		.filter((line) => line.trim().length > 0)
		.slice(-5);
	const snippet = lines.join(" | ").slice(0, 260);
	return `${reason ?? status}: ${snippet}`;
}

/** Extracts visible failing check summaries; holdout failures are anonymized. */
export function summarizeCandidateFailures(candidate: CandidateView): Array<{ name: string; reason: string }> {
	const visibleFailing = candidate.gate.visible
		.filter((run) => run.status !== "passed")
		.map((run) => ({
			name: run.name,
			reason: compactFailureReason(run.failureReason, run.status, run.outputHead, run.outputTail),
		}));
	const holdoutFailing = candidate.gate.holdout
		.filter((run) => run.status !== "passed")
		.map((run) => ({
			name: "a holdout check",
			reason: run.status === "error" ? "holdout check errored" : "holdout check failed",
		}));
	const invariants = candidate.gate.invariantViolations.map((violation) => ({
		name: `invariant:${violation.invariant.kind}`,
		reason: violation.detail,
	}));
	const integrity = candidate.gate.integrity.clean
		? []
		: candidate.gate.integrity.suspicious.map((finding) => ({
				name: `integrity:${finding.kind}`,
				reason: finding.detail,
			}));
	return [...visibleFailing, ...holdoutFailing, ...invariants, ...integrity];
}

function dedupe(items: string[], limit: number): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of items) {
		const item = raw.trim();
		if (!item) continue;
		const key = item.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(item);
		if (out.length >= limit) break;
	}
	return out;
}

/** Finds pairs of candidates that cover different passing visible checks. */
export function describeComplementaryStrengths(candidates: CandidateView[]): string[] {
	if (candidates.length < 2) return [];
	const byCheck = new Map<string, string[]>();
	for (const candidate of candidates) {
		if (!candidate.gate.integrity.clean) continue;
		for (const run of candidate.gate.visible) {
			if (run.status !== "passed") continue;
			const list = byCheck.get(run.name) ?? [];
			list.push(candidate.branch || candidate.commit.slice(0, 8));
			byCheck.set(run.name, list);
		}
	}
	const notes: string[] = [];
	const allCandidates = new Set(candidates.map((c) => c.branch || c.commit.slice(0, 8)));
	for (const [check, branches] of byCheck.entries()) {
		if (branches.length < allCandidates.size && branches.length > 0) {
			notes.push(`check "${check}" passed on ${branches.slice(0, 2).join(", ")} (worth inspecting diff)`);
		}
	}
	return notes.slice(0, 4);
}

/** Parallel-Distill-Refine implementation backed by ledger entries and optional LLM synthesis. */
export class ParallelDistillRefiner implements Refiner {
	readonly #ai?: Ai;
	readonly #baseBrief?: RefineBrief;

	constructor(options: { ai?: Ai; baseBrief?: RefineBrief } = {}) {
		this.#ai = options.ai;
		this.#baseBrief = options.baseBrief;
	}

	async distill(failed: CandidateView[], gate: Gate, entries: LedgerEntry[], _at: Timestamp): Promise<RefineBrief> {
		const sorted = [...failed].sort((a, b) => b.gate.passRatio - a.gate.passRatio);
		const best = sorted[0];
		const failingChecks = best ? summarizeCandidateFailures(best) : [...(this.#baseBrief?.failingChecks ?? [])];

		const ledgerRefuted = entries
			.filter(
				(entry): entry is Extract<LedgerEntry, { kind: "hypothesis" }> =>
					entry.kind === "hypothesis" && entry.status === "refuted",
			)
			.map((entry) => entry.statement);
		const ledgerFacts = entries
			.filter(
				(entry): entry is Extract<LedgerEntry, { kind: "fact" }> =>
					entry.kind === "fact" && entry.confidence !== "speculative",
			)
			.map((entry) => entry.statement);
		const ledgerQuestions = entries
			.filter(
				(entry): entry is Extract<LedgerEntry, { kind: "question" }> =>
					entry.kind === "question" && entry.status === "open",
			)
			.map((entry) => entry.question);

		const attemptSummaries = sorted.slice(0, 4).map((candidate) => {
			const passed = candidate.gate.visible.filter((r) => r.status === "passed").map((r) => r.name);
			const failedVis = candidate.gate.visible.filter((r) => r.status !== "passed").map((r) => r.name);
			return `branch ${candidate.branch} (${Math.round(candidate.gate.passRatio * 100)}%, +${candidate.diffStat.additions}/-${candidate.diffStat.deletions}): ${candidate.summary || "no summary"} | passed: [${passed.join(", ")}] | failed: [${failedVis.join(", ")}]`;
		});

		const complementary = describeComplementaryStrengths(sorted);

		let modelRuledOut: string[] = [];
		let modelUseful: string[] = [];
		let modelNext: string[] = [];

		if (this.#ai && sorted.length > 0) {
			const promptParts = [
				DISTILL_PROMPT,
				`Visible gate checks: ${
					gate.checks
						.filter((check) => check.visibility === "visible")
						.map((check) => check.name)
						.join(", ") || "none"
				}`,
				`Candidates from this round:\n${attemptSummaries.join("\n")}`,
				failingChecks.length
					? `Best candidate failures:\n${failingChecks.map((f) => `- ${f.name}: ${f.reason}`).join("\n")}`
					: "",
				sorted[0]?.diff ? `Best candidate diff (excerpt):\n${sorted[0].diff.slice(0, 4000)}` : "",
				ledgerFacts.length
					? `Ledger facts:\n${ledgerFacts
							.slice(-6)
							.map((f) => `- ${f}`)
							.join("\n")}`
					: "",
			].filter(Boolean);
			try {
				const answer = await this.#ai.call("strategist", promptParts.join("\n\n"), { maxTokens: 1000 });
				const start = answer.text.indexOf("{");
				const end = answer.text.lastIndexOf("}");
				if (start >= 0 && end > start) {
					const parsed = JSON.parse(answer.text.slice(start, end + 1)) as {
						ruledOut?: unknown;
						useful?: unknown;
						nextSteps?: unknown;
					};
					if (Array.isArray(parsed.ruledOut))
						modelRuledOut = parsed.ruledOut.filter((x): x is string => typeof x === "string");
					if (Array.isArray(parsed.useful))
						modelUseful = parsed.useful.filter((x): x is string => typeof x === "string");
					if (Array.isArray(parsed.nextSteps))
						modelNext = parsed.nextSteps.filter((x): x is string => typeof x === "string");
				}
			} catch {
				// Deterministic distillation below remains complete and reliable.
			}
		}

		// Redact any holdout check names that a model might echo from diffs or guesses.
		const holdoutNames = gate.checks
			.filter((check) => check.visibility === "holdout")
			.map((check) => check.name)
			.filter((name) => name.length > 2);
		const scrub = (line: string) => {
			let out = line;
			for (const name of holdoutNames) out = out.replaceAll(name, "a holdout check");
			return out;
		};

		return {
			failingChecks,
			ruledOut: dedupe([...(this.#baseBrief?.ruledOut ?? []), ...ledgerRefuted, ...modelRuledOut.map(scrub)], 12),
			useful: dedupe(
				[...(this.#baseBrief?.useful ?? []), ...ledgerFacts, ...complementary, ...modelUseful.map(scrub)],
				12,
			),
			nextSteps: dedupe([...(this.#baseBrief?.nextSteps ?? []), ...ledgerQuestions, ...modelNext.map(scrub)], 8),
			sourceEntries: [
				...(this.#baseBrief?.sourceEntries ?? []),
				...entries.slice(-12).map((entry) => entry.id),
				...sorted.map((candidate) => candidate.id),
			].slice(-25),
		};
	}
}
