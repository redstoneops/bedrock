// @bedrock/protocol: the Gate. The machine-checkable definition of "done".

import { createHash } from "node:crypto";
import type { Id, Timestamp } from "./ids.ts";

/** What a check proves. `manual` checks are rubric-only fallbacks that need human approval. */
export type CheckKind = "build" | "test" | "lint" | "typecheck" | "command" | "benchmark" | "manual";

/** How a command check's success is decided. Defaults to `exit_code`. */
export type Expectation =
	| { kind: "exit_code"; code: number }
	| { kind: "stdout_contains"; text: string }
	| { kind: "stdout_matches"; pattern: string }
	| { kind: "min_count"; pattern: string; count: number }
	| { kind: "max_duration_ms"; ms: number };

export interface CommandCheck {
	id: Id<"check">;
	name: string;
	kind: CheckKind;
	/** Shell command, run with `bash -lc` unless `shell` says otherwise. */
	command: string;
	cwd?: string;
	timeoutMs?: number;
	env?: Record<string, string>;
	expect: Expectation;
	/** Acceptance checks written for this mission must fail before the fix and pass after. */
	origin: "existing" | "acceptance" | "holdout";
	/** Visible checks run by workers and the verifier; holdout checks run only by the verifier. */
	visibility: "visible" | "holdout";
	/** Set by the compiler when it proved the check fails on the pre-fix tree. */
	baseline?: { failsWithoutFix: boolean; evidenceId?: Id<"entry">; justification?: string };
}

/** Things that must stay true even when every check passes. */
export type Invariant =
	| { kind: "files_unchanged"; paths: string[]; reason: string }
	| { kind: "command_passes"; name: string; command: string; reason: string }
	| { kind: "paths_untouched"; globs: string[]; reason: string }
	| { kind: "no_new_dependencies"; reason: string }
	| { kind: "public_api_unchanged"; entrypoints: string[]; reason: string };

export type RubricSeverity = "blocker" | "major" | "minor";

/** A repo-grounded criterion for qualities that cannot be executed (Agentic Rubrics style). */
export interface RubricCriterion {
	id: string;
	criterion: string;
	weight: number;
	severity: RubricSeverity;
	/** Concrete evidence a judge should look for, e.g. a path or a test name. */
	evidenceHint?: string;
}

/** Rules the harness enforces against reward hacking and accidental damage. */
export interface IntegrityRules {
	/** Fingerprint of root package scripts and direct Node test entrypoints used by the gate. */
	scriptInputs?: { names: string[]; files: string[]; digest: string };
	/** Files a worker may never modify (gate material, holdout tests, eval fixtures). */
	protectedPaths: string[];
	/** Files whose modification is allowed but must carry a ledger justification. */
	justifyPaths: string[];
	/** Forbid reading git history/remotes for answers. */
	forbidHistoryMining: boolean;
	/** Forbid network access from checks and workers unless allowlisted. */
	networkAllowlist: string[];
	/** Which path globs count as tests, for the diff monitor. */
	testGlobs: string[];
}

export type GateOrigin = "user" | "compiled" | "merged";

/** The compiled gate. Immutable once approved; changes create a new version. */
export interface Gate {
	id: Id<"gate">;
	missionId: Id<"mission">;
	version: number;
	origin: GateOrigin;
	createdAt: Timestamp;
	checks: CommandCheck[];
	invariants: Invariant[];
	rubric: RubricCriterion[];
	integrity: IntegrityRules;
	/** User-supplied `--gate` commands are always included and cannot be weakened. */
	userSupplied: string[];
	approved: boolean;
	approvedBy?: "user" | "policy";
	/** Rationale the compiler gives for the gate it produced. */
	rationale?: string;
}

export type CheckStatus = "passed" | "failed" | "skipped" | "error" | "not_run";

/** One execution of one check against one tree. */
export interface CheckRun {
	checkId: Id<"check">;
	name: string;
	status: CheckStatus;
	exitCode?: number;
	durationMs: number;
	/** Artifact handle holding the truncated output, when there was output. */
	artifact?: Id<"artifact">;
	/** First and last lines inlined for UI and prompt use. */
	outputHead?: string;
	outputTail?: string;
	truncated?: boolean;
	startedAt: Timestamp;
	failureReason?: string;
}

/** Result of running one gate (visible checks, holdout, invariants, rubric). */
export interface GateResult {
	gateId: Id<"gate">;
	gateVersion: number;
	/** Legacy records can be displayed without a digest, but cannot authorize a pass. */
	gateDigest?: string;
	/** Tree hash the checks ran against. Evidence is bound to this, not to a message. */
	treeHash: string;
	commit?: string;
	startedAt: Timestamp;
	finishedAt: Timestamp;
	visible: CheckRun[];
	holdout: CheckRun[];
	invariantViolations: InvariantViolation[];
	rubricScore?: number;
	rubricVerdicts?: RubricVerdict[];
	integrity: IntegrityReport;
	unverifiedReason?: string;
	passed: boolean;
	/** Fraction of executed checks that passed, 0..1. Drives budget decisions. */
	passRatio: number;
}

export interface InvariantViolation {
	invariant: Invariant;
	detail: string;
}

export interface RubricVerdict {
	criterionId: string;
	score: number;
	justification: string;
	/** True when the judge could not find supporting evidence. */
	unverified: boolean;
}

/** Findings from the diff monitor, used to spot reward hacking. */
export interface IntegrityReport {
	changedPaths: string[];
	protectedTouched: string[];
	unjustified: string[];
	suspicious: Suspicion[];
	clean: boolean;
}

export interface Suspicion {
	kind:
		| "test_modified"
		| "test_skipped"
		| "test_special_cased"
		| "evaluation_file_read"
		| "history_mined"
		| "network_used"
		| "gate_weakened"
		| "monkey_patched"
		| "hardcoded_expected_output";
	path?: string;
	detail: string;
	severity: "info" | "warning" | "critical";
}

/** Harness-computed verdict on a mission. Never derived from model text. */
export type FinalState = "passed" | "partial" | "failed" | "unverified" | "cancelled" | "exhausted";

/** Bind evidence to the executable definition, including hidden checks. Preserve array order. */
export function gateDigest(gate: Gate): string {
	const { id, missionId, version, checks, invariants, rubric, integrity, userSupplied } = gate;
	const definition = { id, missionId, version, checks, invariants, rubric, integrity, userSupplied };
	const canonical = JSON.stringify(definition, (_, value: unknown) =>
		value && typeof value === "object" && !Array.isArray(value)
			? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: value,
	);
	return createHash("sha256").update(canonical).digest("hex");
}

/** One complete execution on the expected tree. A status flag alone is never sufficient. */
export function hasCheckEvidence(result: GateResult, gate: Gate, treeHash: string | undefined): boolean {
	if (
		!treeHash ||
		result.treeHash !== treeHash ||
		result.gateId !== gate.id ||
		result.gateVersion !== gate.version ||
		result.gateDigest !== gateDigest(gate) ||
		!result.passed ||
		result.unverifiedReason !== undefined ||
		result.passRatio !== 1 ||
		!result.integrity.clean ||
		result.integrity.protectedTouched.length > 0 ||
		result.integrity.suspicious.some((finding) => finding.severity === "critical") ||
		result.invariantViolations.length > 0 ||
		!gate.checks.some(
			(check) =>
				check.baseline?.failsWithoutFix !== false && !(check.origin === "existing" && check.name === "install"),
		)
	)
		return false;

	const pending = new Map(gate.checks.map((check) => [check.id, check]));
	if (pending.size !== gate.checks.length) return false;
	for (const visibility of ["visible", "holdout"] as const) {
		for (const run of result[visibility]) {
			const check = pending.get(run.checkId);
			if (
				!check ||
				check.visibility !== visibility ||
				check.name !== run.name ||
				check.kind === "manual" ||
				run.status !== "passed" ||
				run.failureReason !== undefined ||
				run.exitCode !== (check.expect.kind === "exit_code" ? check.expect.code : 0)
			)
				return false;
			pending.delete(run.checkId);
		}
	}
	return pending.size === 0;
}

/** A rubric may veto an execution. No model score can substitute for a command. */
export function isPassing(result: GateResult, gate?: Gate, treeHash?: string): boolean {
	if (!gate || !hasCheckEvidence(result, gate, treeHash)) return false;
	return gate.rubric.every((criterion) => {
		if (criterion.severity !== "blocker") return true;
		const verdicts = result.rubricVerdicts?.filter((item) => item.criterionId === criterion.id);
		return verdicts?.length === 1 && !verdicts[0].unverified && [1, 2].includes(verdicts[0].score);
	});
}
