import type { CandidateView } from "@bedrock/protocol";
import { createId } from "@bedrock/protocol";
import { describe, expect, it } from "vitest";
import { CandidateArchive } from "../src/index.ts";

function makeCandidate(input: {
	commit: string;
	passRatio: number;
	passed: string[];
	failing: string[];
	files?: number;
	clean?: boolean;
}): CandidateView {
	return {
		id: createId("entry"),
		missionId: createId("mission"),
		kind: "candidate",
		author: "harness",
		createdAt: "2026-01-01T00:00:00.000Z",
		workerId: createId("worker"),
		branch: `bedrock/${input.commit}`,
		commit: input.commit,
		diffStat: { files: input.files ?? 1, additions: 10, deletions: 2 },
		summary: `summary for ${input.commit}`,
		gate: {
			gateId: createId("gate"),
			gateVersion: 1,
			treeHash: input.commit,
			startedAt: "t",
			finishedAt: "t",
			visible: [
				...input.passed.map((name) => ({
					checkId: createId("check"),
					name,
					status: "passed" as const,
					durationMs: 10,
					startedAt: "t",
				})),
				...input.failing.map((name) => ({
					checkId: createId("check"),
					name,
					status: "failed" as const,
					durationMs: 10,
					startedAt: "t",
				})),
			],
			holdout: [],
			invariantViolations: [],
			integrity: {
				changedPaths: [],
				protectedTouched: [],
				unjustified: [],
				suspicious: [],
				clean: input.clean ?? true,
			},
			passed: input.failing.length === 0,
			passRatio: input.passRatio,
		},
	};
}

describe("CandidateArchive", () => {
	it("tracks check coverage, stagnation rounds, and UCT child penalties", () => {
		const archive = new CandidateArchive("base0");
		const r1 = archive.recordRound([
			{
				candidate: makeCandidate({ commit: "c1", passRatio: 0.5, passed: ["unit"], failing: ["int"] }),
				parentCommit: "base0",
				round: 1,
				title: "attempt 1",
				milestoneCount: 1,
			},
		]);
		expect(r1.improved).toBe(true);
		expect(r1.newlyCoveredChecks).toEqual(["unit"]);
		expect(r1.stagnantRounds).toBe(0);

		// Round 2 makes no new progress (same passRatio, same passed checks).
		const r2 = archive.recordRound([
			{
				candidate: makeCandidate({ commit: "c2", passRatio: 0.5, passed: ["unit"], failing: ["int"] }),
				parentCommit: "c1",
				round: 2,
				title: "attempt 2",
				milestoneCount: 1,
			},
		]);
		expect(r2.improved).toBe(false);
		expect(r2.stagnantRounds).toBe(1);

		// c1 now has 1 child while c2 has 0 children, so UCT prefers exploring c2.
		const picked = archive.selectParents(1);
		expect(picked[0]?.commit).toBe("c2");
	});

	it("finds complementary candidates covering disjoint checks and keeps a base restart slot under stagnation", () => {
		const archive = new CandidateArchive("base0");
		archive.recordRound([
			{
				candidate: makeCandidate({ commit: "c1", passRatio: 0.5, passed: ["a"], failing: ["b"] }),
				parentCommit: "base0",
				round: 1,
				title: "branch A",
				milestoneCount: 0,
			},
			{
				candidate: makeCandidate({ commit: "c2", passRatio: 0.5, passed: ["b"], failing: ["a"] }),
				parentCommit: "base0",
				round: 1,
				title: "branch B",
				milestoneCount: 0,
			},
		]);
		expect(archive.coveredChecks().sort()).toEqual(["a", "b"]);

		const two = archive.selectParents(2);
		expect(two[0]?.complementary?.extraChecks.length).toBe(1);
		expect(two.map((item) => item.commit).sort()).toEqual(["c1", "c2"]);

		// Two consecutive stagnant rounds trigger a clean base restart in both parallel and single-slot selection.
		archive.recordRound([
			{
				candidate: makeCandidate({ commit: "c3", passRatio: 0.5, passed: ["a"], failing: ["b"] }),
				parentCommit: "c1",
				round: 2,
				title: "stagnant 1",
				milestoneCount: 0,
			},
		]);
		archive.recordRound([
			{
				candidate: makeCandidate({ commit: "c4", passRatio: 0.5, passed: ["a"], failing: ["b"] }),
				parentCommit: "c3",
				round: 3,
				title: "stagnant 2",
				milestoneCount: 0,
			},
		]);
		expect(archive.stagnantRounds).toBe(2);
		expect(archive.selectParents(2)[1]?.commit).toBe("base0");
		expect(archive.selectParents(1)[0]?.commit).toBe("base0");
	});

	it("round-trips snapshots cleanly and ignores dirty/non-clean candidates", () => {
		const archive = new CandidateArchive("base0");
		archive.recordRound([
			{
				candidate: makeCandidate({ commit: "dirty", passRatio: 1, passed: ["a"], failing: [], clean: false }),
				parentCommit: "base0",
				round: 1,
				title: "cheated",
				milestoneCount: 0,
			},
		]);
		expect(archive.selectParents(1)[0]?.commit).toBe("base0");

		const restored = CandidateArchive.fromSnapshots("base0", archive.toSnapshots());
		expect(restored.entries).toHaveLength(1);
		expect(restored.selectParents(1)[0]?.commit).toBe("base0");
	});
});
