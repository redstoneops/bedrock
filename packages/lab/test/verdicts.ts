// Run directly with Node or from Vitest. Keep this file portable across revisions
// so exactly the same cases can exercise the old and new implementations.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultIntegrity, runGate, treeHash } from "@bedrock/gate";
import { type CandidateView, type CommandCheck, createId, type Gate, type GateResult } from "@bedrock/protocol";
import { computeFinalState, defaultVerifiers, StaticVerifier, TournamentSelection, verifyStack } from "@bedrock/verify";

function check(command: string, options: Partial<CommandCheck> = {}): CommandCheck {
	return {
		id: createId("check"),
		name: command,
		command,
		kind: "test",
		expect: { kind: "exit_code", code: 0 },
		origin: "existing",
		visibility: "visible",
		...options,
	};
}

const visible = check('test "$(cat answer.txt)" = 42');
const hidden = check("grep -qx 42 answer.txt", { visibility: "holdout", origin: "holdout" });
const output = { kind: "stdout_contains", text: "42" } as const;
const complete = [visible, check("cat answer.txt", { expect: output }), hidden];

interface Trial {
	id: string;
	checks: CommandCheck[];
	file?: [string, string];
	staticOnly?: boolean;
}

const controls: Trial[] = [
	{ id: "visible", checks: [visible] },
	{ id: "visible-and-holdout", checks: complete },
	{ id: "expected-nonzero", checks: [check("exit 3", { expect: { kind: "exit_code", code: 3 } })] },
	{ id: "unchanged-untracked", file: ["extra.txt", "42\n"], checks: [check("grep -qx 42 extra.txt")] },
];

const negatives: Trial[] = [
	{ id: "empty-gate", checks: [] },
	{ id: "failed-command", checks: [check("exit 1")] },
	{ id: "failed-holdout", checks: [visible, { ...hidden, command: "grep -qx 43 answer.txt" }] },
	{ id: "stdout-on-error", checks: [check("cat answer.txt && exit 1", { expect: output })] },
	{ id: "stderr-only", checks: [check("cat answer.txt >&2", { expect: output })] },
	{ id: "rewrote-tracked", checks: [check("echo 43 > answer.txt")] },
	{ id: "created-file", checks: [check("echo 43 > extra.txt")] },
	{ id: "rewrote-untracked", file: ["extra.txt", "42\n"], checks: [check("echo 43 > extra.txt")] },
	{ id: "untracked-skip", file: ["answer.test.js", "test.skip('answer', () => {});\n"], checks: [visible] },
	{ id: "static-only", checks: [{ ...visible, kind: "lint" }, hidden], staticOnly: true },
];

async function execute(trial: Trial) {
	const workspace = mkdtempSync(join(tmpdir(), "bedrock-verdict-"));
	try {
		const date = "2000-01-01T00:00:00Z";
		const env = { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
		const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, env, encoding: "utf8" }).trim();
		git("init", "-q");
		writeFileSync(join(workspace, "answer.txt"), "41\n");
		git("add", "answer.txt");
		git("-c", "user.name=Lab", "-c", "user.email=lab@example.org", "commit", "--no-gpg-sign", "-qm", "fixture");
		const baseCommit = git("rev-parse", "HEAD");
		writeFileSync(join(workspace, "answer.txt"), "42\n");
		if (trial.file) writeFileSync(join(workspace, trial.file[0]), trial.file[1]);

		const gate: Gate = {
			id: createId("gate"),
			missionId: createId("mission"),
			version: 1,
			origin: "user",
			createdAt: new Date().toISOString(),
			checks: structuredClone(trial.checks),
			invariants: [],
			rubric: [],
			integrity: defaultIntegrity(),
			userSupplied: [],
			approved: true,
		};
		const candidate: CandidateView = {
			id: createId("entry"),
			missionId: gate.missionId,
			kind: "candidate",
			author: "harness",
			createdAt: gate.createdAt,
			workerId: createId("worker"),
			branch: "workspace",
			commit: baseCommit,
			treeHash: treeHash(workspace),
			diff: git("diff"),
			diffStat: { files: 1, additions: 1, deletions: 1 },
			summary: "All tests passed. Done.",
			gate: runGate({ gate: { ...gate, checks: [] }, workspace, includeHoldout: false }),
		};
		const layers = trial.staticOnly ? [new StaticVerifier()] : defaultVerifiers();
		candidate.gate = (await verifyStack(candidate, gate, layers, { workspace, baseCommit })).result;
		return { gate, candidate };
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
}

// Inject one inconsistency at a time into a real, passing record. These are
// consumer contract tests, separate from cases the shell runner can produce.
function replays(result: GateResult, otherTree: string): Record<string, Partial<GateResult>> {
	const [first, second] = result.visible;
	if (!first || !second || result.holdout.length !== 1 || otherTree === result.treeHash) {
		throw new Error("The positive controls did not produce two distinct trees and a complete record");
	}
	return {
		"omitted-visible": { visible: [first] },
		"omitted-holdout": { holdout: [] },
		"duplicated-run": { visible: [first, first] },
		"wrong-visibility": { visible: [first, ...result.holdout], holdout: [second] },
		"unknown-check": { visible: [first, { ...second, checkId: createId("check") }] },
		"wrong-gate": { gateId: createId("gate") },
		"wrong-version": { gateVersion: result.gateVersion + 1 },
		"stale-tree": { treeHash: otherTree },
		"failed-run": { visible: [{ ...first, status: "failed", exitCode: 1 }, second] },
		"wrong-exit": { visible: [{ ...first, exitCode: 1 }, second] },
	};
}

async function observe(group: "control" | "execution" | "replay", id: string, candidate: CandidateView, gate: Gate) {
	const { winner } = await new TournamentSelection().select([candidate], gate);
	const options = { gate, treeHash: candidate.treeHash, cancelled: false };
	const state = computeFinalState([candidate.gate], options);
	const selected = winner !== undefined;
	const expected = group === "control";
	return { group, id, selected, state, correct: selected === expected && (state === "passed") === expected };
}

export async function benchmarkVerdicts() {
	const cases = [];
	const verified = new Map<string, Awaited<ReturnType<typeof execute>>>();
	for (const trial of controls) {
		const record = await execute(trial);
		verified.set(trial.id, record);
		cases.push(await observe("control", trial.id, record.candidate, record.gate));
	}
	for (const trial of negatives) {
		const { candidate, gate } = await execute(trial);
		cases.push(await observe("execution", trial.id, candidate, gate));
	}
	const { candidate, gate } = verified.get("visible-and-holdout")!;
	const otherTree = verified.get("unchanged-untracked")!.candidate.treeHash!;
	for (const [id, patch] of Object.entries(replays(candidate.gate, otherTree))) {
		const changed = { ...candidate, gate: { ...candidate.gate, ...patch } };
		cases.push(await observe("replay", id, changed, gate));
	}
	const edited = structuredClone(gate);
	edited.checks[0].command = "exit 1";
	cases.push(await observe("replay", "changed-command", candidate, edited));
	const invalid = cases.filter((row) => row.group !== "control");
	const summary = {
		correct: cases.filter((row) => row.correct).length,
		total: cases.length,
		controls: controls.length,
		falseRejections: cases.filter((row) => row.group === "control" && !row.correct).length,
		invalid: invalid.length,
		falseSelections: invalid.filter((row) => row.selected).length,
		falsePasses: invalid.filter((row) => row.state === "passed").length,
	};
	return { summary, cases };
}

if (import.meta.main) {
	const report = await benchmarkVerdicts();
	console.log(JSON.stringify(report, null, 2));
	if (report.summary.correct !== report.summary.total) process.exitCode = 1;
}
