// @bedrock/core: evolutionary candidate archive with UCT/DGM parent selection.
//
// Ideas from Darwin Godel Machine (score * child-exploration archive) and
// Moatless Tree Search (UCT score with exploration & diversity terms);
// reimplemented in Bedrock types. Instead of greedily continuing only from one
// "furthest" commit, the archive tracks every non-empty candidate across rounds,
// balances exploiting high-scoring partial solutions with exploring under-visited
// branches or restarting from base on stagnation, and spots complementary pairs
// whose passing check sets cover more together than any single branch.

import type { ArchiveCandidateSnapshot, CandidateView } from "@bedrock/protocol";

export interface SelectedParent {
	commit: string;
	title: string;
	score: number;
	reason: string;
	/** Optional sibling commit whose passing checks complement this parent. */
	complementary?: { commit: string; title: string; extraChecks: string[] };
}

export interface RoundProgress {
	improved: boolean;
	newlyCoveredChecks: string[];
	bestPassRatio: number;
	stagnantRounds: number;
}

export interface AddCandidateInput {
	candidate: CandidateView;
	parentCommit: string;
	round: number;
	title: string;
	milestoneCount: number;
}

export class CandidateArchive {
	readonly baseCommit: string;
	#entries: ArchiveCandidateSnapshot[] = [];
	#byCommit = new Map<string, ArchiveCandidateSnapshot>();
	#coveredChecks = new Set<string>();
	#bestPassRatio = 0;
	#stagnantRounds = 0;

	constructor(baseCommit: string, initial: ArchiveCandidateSnapshot[] = []) {
		this.baseCommit = baseCommit;
		for (const entry of initial) {
			this.#entries.push({ ...entry });
			this.#byCommit.set(entry.commit, this.#entries[this.#entries.length - 1]);
			for (const check of entry.passedChecks) this.#coveredChecks.add(check);
			if (entry.integrityClean && entry.passRatio > this.#bestPassRatio) this.#bestPassRatio = entry.passRatio;
		}
	}

	static fromSnapshots(baseCommit: string, snapshots: ArchiveCandidateSnapshot[]): CandidateArchive {
		return new CandidateArchive(baseCommit, snapshots);
	}

	get entries(): readonly ArchiveCandidateSnapshot[] {
		return this.#entries;
	}

	get stagnantRounds(): number {
		return this.#stagnantRounds;
	}

	get bestPassRatio(): number {
		return this.#bestPassRatio;
	}

	setStagnantRounds(value: number): void {
		this.#stagnantRounds = Math.max(0, value);
	}

	coveredChecks(): string[] {
		return [...this.#coveredChecks];
	}

	/** Records one round's candidates and reports whether verified progress was made. */
	recordRound(items: AddCandidateInput[]): RoundProgress {
		const newlyCovered: string[] = [];
		let improved = false;

		for (const item of items) {
			const { candidate } = item;
			const passedChecks = candidate.gate.visible.filter((run) => run.status === "passed").map((run) => run.name);
			const failingChecks = [
				...candidate.gate.visible.filter((run) => run.status !== "passed").map((run) => run.name),
				...candidate.gate.holdout.filter((run) => run.status !== "passed").map(() => "holdout check"),
			];

			if (candidate.gate.integrity.clean) {
				for (const name of passedChecks) {
					if (!this.#coveredChecks.has(name)) {
						this.#coveredChecks.add(name);
						newlyCovered.push(name);
						improved = true;
					}
				}
				if (candidate.gate.passRatio > this.#bestPassRatio + 1e-6) {
					this.#bestPassRatio = candidate.gate.passRatio;
					improved = true;
				}
			}

			// Avoid duplicating identical commits in the archive, while updating parent child count.
			if (this.#byCommit.has(candidate.commit)) continue;
			const parent = this.#byCommit.get(item.parentCommit);
			if (parent) parent.childrenCount += 1;

			const snapshot: ArchiveCandidateSnapshot = {
				id: candidate.id,
				commit: candidate.commit,
				parentCommit: item.parentCommit,
				branch: candidate.branch,
				round: item.round,
				title: item.title,
				summary: candidate.summary,
				passRatio: candidate.gate.passRatio,
				passedChecks,
				failingChecks,
				milestoneCount: item.milestoneCount,
				rubricScore: candidate.rubricScore,
				diffSize: candidate.diffStat.additions + candidate.diffStat.deletions,
				integrityClean: candidate.gate.integrity.clean,
				childrenCount: 0,
			};
			this.#entries.push(snapshot);
			this.#byCommit.set(snapshot.commit, snapshot);
		}

		// Also count milestone gain when checks are absent or unchanged.
		if (!improved && items.some((item) => item.milestoneCount > 0 && item.candidate.diffStat.files > 0)) {
			const prevMaxMilestones = Math.max(
				0,
				...this.#entries.slice(0, -items.length).map((entry) => entry.milestoneCount),
			);
			if (items.some((item) => item.milestoneCount > prevMaxMilestones)) improved = true;
		}

		this.#stagnantRounds = improved ? 0 : this.#stagnantRounds + 1;
		return {
			improved,
			newlyCoveredChecks: newlyCovered,
			bestPassRatio: this.#bestPassRatio,
			stagnantRounds: this.#stagnantRounds,
		};
	}

	/**
	 * Computes UCT + DGM quality-diversity score for an archived candidate.
	 * Balances exploitation (pass ratio, milestones, rare-check coverage) with
	 * exploration (penalizing heavily branched parents).
	 */
	uctScore(entry: ArchiveCandidateSnapshot, checkFrequency: Map<string, number>): number {
		if (!entry.integrityClean || entry.diffSize === 0) return -Infinity;
		const total = Math.max(1, this.#entries.length);
		const quality = entry.passRatio + entry.milestoneCount * 0.15 + (entry.rubricScore ?? 0) * 0.1;
		let novelty = 0;
		for (const check of entry.passedChecks) {
			const freq = checkFrequency.get(check) ?? 1;
			novelty += 0.15 / freq;
		}
		const exploration = 0.35 * Math.sqrt(Math.log(total + 1) / (1 + entry.childrenCount));
		// Small parsimony preference when quality & exploration tie.
		const parsimony = Math.min(0.05, 5 / Math.max(10, entry.diffSize)) * 0.2;
		return quality + novelty + exploration + parsimony;
	}

	/** Finds a sibling candidate that passes checks missing from `entry`. */
	findComplementary(entry: ArchiveCandidateSnapshot): SelectedParent["complementary"] {
		const mine = new Set(entry.passedChecks);
		let best: { commit: string; title: string; extraChecks: string[] } | undefined;
		for (const other of this.#entries) {
			if (other.commit === entry.commit || !other.integrityClean || other.diffSize === 0) continue;
			const extra = other.passedChecks.filter((check) => !mine.has(check));
			if (extra.length > 0 && (!best || extra.length > best.extraChecks.length)) {
				best = { commit: other.commit, title: other.title, extraChecks: extra };
			}
		}
		return best;
	}

	/**
	 * Selects `count` starting commits for the next round's workers:
	 * - Under normal progress, picks top UCT candidates and assigns at most one
	 *   fresh `baseCommit` explorer when running parallel workers.
	 * - Under stagnation (`stagnantRounds >= 2`), forces at least one fresh
	 *   restart from `baseCommit` so the search escapes local optima.
	 */
	selectParents(count: number): SelectedParent[] {
		const eligible = this.#entries.filter((entry) => entry.integrityClean && entry.diffSize > 0 && entry.commit);
		if (eligible.length === 0 || !this.baseCommit) {
			return Array.from({ length: count }, () => ({
				commit: this.baseCommit,
				title: "base",
				score: 0,
				reason: "no verified non-empty candidate yet; starting from base",
			}));
		}

		const checkFrequency = new Map<string, number>();
		for (const entry of eligible) {
			for (const check of entry.passedChecks) {
				checkFrequency.set(check, (checkFrequency.get(check) ?? 0) + 1);
			}
		}

		const ranked = [...eligible]
			.map((entry) => ({ entry, score: this.uctScore(entry, checkFrequency) }))
			.sort((a, b) => b.score - a.score);

		const selected: SelectedParent[] = [];
		const usedCommits = new Set<string>();

		// If stagnant for 2+ rounds, allocate one slot to a clean base restart first (or second if parallel).
		const forceBaseSlot = this.#stagnantRounds >= 2;
		if (forceBaseSlot && count === 1) {
			return [
				{
					commit: this.baseCommit,
					title: "fresh base restart",
					score: 0,
					reason: `${this.#stagnantRounds} stagnant round(s); restarting from clean base with distilled knowledge`,
				},
			];
		}

		for (const item of ranked) {
			if (selected.length >= count) break;
			if (usedCommits.has(item.entry.commit)) continue;
			usedCommits.add(item.entry.commit);
			selected.push({
				commit: item.entry.commit,
				title: item.entry.title,
				score: item.score,
				reason: `UCT=${item.score.toFixed(2)} (${Math.round(item.entry.passRatio * 100)}% checks, ${item.entry.childrenCount} children)`,
				complementary: this.findComplementary(item.entry),
			});
		}

		// Reserve the last slot of a parallel round for a fresh base exploration (or when stagnant).
		if (count > 1 && (forceBaseSlot || selected.length < count) && this.baseCommit) {
			const baseChoice: SelectedParent = {
				commit: this.baseCommit,
				title: "fresh base",
				score: 0,
				reason: forceBaseSlot
					? `${this.#stagnantRounds} stagnant round(s); dedicating a parallel slot to a clean base restart`
					: "parallel diversity slot from clean base",
			};
			if (selected.length < count) selected.push(baseChoice);
			else selected[selected.length - 1] = baseChoice;
		}

		while (selected.length < count) {
			const fallback = selected[0] ?? {
				commit: this.baseCommit,
				title: "base",
				score: 0,
				reason: "fallback to base",
			};
			selected.push({ ...fallback });
		}
		return selected;
	}

	toSnapshots(): ArchiveCandidateSnapshot[] {
		return this.#entries.map((entry) => ({ ...entry }));
	}
}
