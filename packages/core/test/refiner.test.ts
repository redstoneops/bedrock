import { Ai } from "@bedrock/ai";
import { compileGate } from "@bedrock/gate";
import {
	type CandidateView,
	createId,
	defaultConfig,
	type Gate,
	type LedgerEntry,
	type Mission,
} from "@bedrock/protocol";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { filterVacuousDraftedChecks, ParallelDistillRefiner } from "../src/index.ts";

function makeMission(): Mission {
	return {
		id: createId("mission"),
		spec: { goal: "fix parser & lexer", mode: "run", budget: {}, isolation: "worktree" },
		status: "running",
		phase: "refine",
		createdAt: "t",
		updatedAt: "t",
		workspace: "/w",
		baseTree: "a",
	};
}

function makeGate(): Gate {
	const gate = compileGate(makeMission());
	return {
		...gate,
		checks: [
			{
				id: createId("check"),
				name: "unit-parser",
				kind: "test",
				command: "npm test",
				expect: { kind: "exit_code", code: 0 },
				origin: "existing",
				visibility: "visible",
			},
			{
				id: createId("check"),
				name: "unit-lexer",
				kind: "test",
				command: "npm run lint",
				expect: { kind: "exit_code", code: 0 },
				origin: "existing",
				visibility: "visible",
			},
			{
				id: createId("check"),
				name: "secret-holdout-eval",
				kind: "test",
				command: "node secret.js",
				expect: { kind: "exit_code", code: 0 },
				origin: "holdout",
				visibility: "holdout",
			},
		],
	};
}

function makeCandidate(opts: {
	branch: string;
	passRatio: number;
	parserPassed: boolean;
	lexerPassed: boolean;
	holdoutPassed: boolean;
	tail?: string;
}): CandidateView {
	const gate = makeGate();
	return {
		id: createId("entry"),
		missionId: gate.missionId,
		kind: "candidate",
		author: "harness",
		createdAt: "t",
		workerId: createId("worker"),
		branch: opts.branch,
		commit: opts.branch,
		diffStat: { files: 1, additions: 5, deletions: 2 },
		summary: `tried ${opts.branch}`,
		diff: "diff --git a/src/p.ts b/src/p.ts\n+broken",
		gate: {
			gateId: gate.id,
			gateVersion: 1,
			treeHash: "h",
			startedAt: "t",
			finishedAt: "t",
			visible: [
				{
					checkId: gate.checks[0].id,
					name: "unit-parser",
					status: opts.parserPassed ? "passed" : "failed",
					durationMs: 10,
					startedAt: "t",
					failureReason: opts.parserPassed ? undefined : "expected exit 0, got 1",
					outputTail: opts.parserPassed ? undefined : (opts.tail ?? "AssertionError: token mismatch"),
				},
				{
					checkId: gate.checks[1].id,
					name: "unit-lexer",
					status: opts.lexerPassed ? "passed" : "failed",
					durationMs: 10,
					startedAt: "t",
					failureReason: opts.lexerPassed ? undefined : "expected exit 0, got 1",
				},
			],
			holdout: [
				{
					checkId: gate.checks[2].id,
					name: "secret-holdout-eval",
					status: opts.holdoutPassed ? "passed" : "failed",
					durationMs: 10,
					startedAt: "t",
					failureReason: "holdout secret mismatch",
				},
			],
			invariantViolations: [],
			integrity: { changedPaths: [], protectedTouched: [], unjustified: [], suspicious: [], clean: true },
			passed: false,
			passRatio: opts.passRatio,
		},
	};
}

describe("ParallelDistillRefiner", () => {
	it("distills failing check error tails, complementary candidates, and redacts holdout names", async () => {
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage(
				JSON.stringify({
					ruledOut: ["naive token lookahead fails secret-holdout-eval"],
					useful: ["branch-a passes unit-parser"],
					nextSteps: ["combine branch-a parser with branch-b lexer"],
				}),
			),
		]);
		const ai = new Ai({ config: defaultConfig(), models });
		const refiner = new ParallelDistillRefiner({ ai });

		const c1 = makeCandidate({
			branch: "branch-a",
			passRatio: 0.5,
			parserPassed: true,
			lexerPassed: false,
			holdoutPassed: false,
		});
		const c2 = makeCandidate({
			branch: "branch-b",
			passRatio: 0.5,
			parserPassed: false,
			lexerPassed: true,
			holdoutPassed: false,
			tail: "SyntaxError: bad EOF",
		});

		const entries: LedgerEntry[] = [
			{
				id: createId("entry"),
				missionId: makeMission().id,
				kind: "fact",
				author: "worker",
				createdAt: "t",
				statement: "src/lexer.ts skips trailing newlines",
				confidence: "certain",
			},
		];

		const brief = await refiner.distill([c1, c2], makeGate(), entries, "t");
		expect(brief.failingChecks.some((f) => f.name === "unit-lexer")).toBe(true);
		expect(brief.failingChecks.some((f) => f.name === "a holdout check")).toBe(true);
		expect(JSON.stringify(brief)).not.toContain("secret-holdout-eval");
		expect(brief.useful.some((u) => u.includes("branch-a"))).toBe(true);
		expect(brief.useful).toContain("src/lexer.ts skips trailing newlines");
		expect(brief.nextSteps).toContain("combine branch-a parser with branch-b lexer");
	});

	it("filters individual vacuous drafted checks while keeping non-vacuous ones", () => {
		const gate = makeGate();
		const c1 = gate.checks[0];
		const c2 = gate.checks[1];
		const filtered = filterVacuousDraftedChecks([c1, c2], {
			visible: [
				{ checkId: c1.id, name: c1.name, status: "passed", durationMs: 1, startedAt: "t" },
				{ checkId: c2.id, name: c2.name, status: "failed", durationMs: 1, startedAt: "t" },
			],
		});
		expect(filtered.dropped).toEqual([c1]);
		expect(filtered.kept).toEqual([c2]);
	});
});
