// @bedrock/gate: synchronous and async checks use the same evidence and verdict rules.
import { type ChildProcessByStdio, spawn, spawnSync } from "node:child_process";
import type { Readable } from "node:stream";
import { type ArtifactStore, type TruncationOptions, truncateOutput } from "@bedrock/context";
import { type CheckRun, type CommandCheck, type Gate, type GateResult, gateDigest, type Id } from "@bedrock/protocol";
import { scriptsMatch } from "./inputs.ts";
import { checkInvariants, failedInspection, monitorIntegrity } from "./integrity.ts";
import { treeHash } from "./tree.ts";

export { checkInvariants, monitorIntegrity } from "./integrity.ts";
export { changedFiles, type FileSnapshot, hashTree, treeHash } from "./tree.ts";
export type { Id };

export interface RunGateOptions {
	gate: Gate;
	workspace: string;
	/** Worker-facing runs must omit holdout checks. */
	includeHoldout: boolean;
	/** Only these check ids/names, for rerunning one check in the TUI. */
	only?: string[];
	defaultTimeoutMs?: number;
	artifacts?: ArtifactStore;
	/** Base commit used by the diff monitor. */
	baseCommit?: string;
	truncation?: TruncationOptions;
}

interface CheckOptions {
	timeoutMs?: number;
	artifacts?: ArtifactStore;
	truncation?: TruncationOptions;
}

const MAX_BYTES = 64 * 1024 * 1024;

function matchesExpectation(
	check: CommandCheck,
	exitCode: number,
	stdout: string,
	durationMs: number,
): string | undefined {
	const expect = check.expect;
	// An explicit exit_code is the only way a nonzero process exit can be success.
	if (expect.kind === "exit_code" || exitCode !== 0) {
		const expected = expect.kind === "exit_code" ? expect.code : 0;
		return exitCode === expected ? undefined : `expected exit ${expected}, got ${exitCode}`;
	}
	switch (expect.kind) {
		case "stdout_contains":
			if (!expect.text) throw new Error("expected text cannot be empty");
			return stdout.includes(expect.text) ? undefined : `stdout does not contain "${expect.text}"`;
		case "stdout_matches":
			if (!expect.pattern) throw new Error("expected pattern cannot be empty");
			return new RegExp(expect.pattern, "m").test(stdout) ? undefined : `stdout does not match /${expect.pattern}/`;
		case "min_count": {
			if (!expect.pattern || !Number.isSafeInteger(expect.count) || expect.count <= 0)
				throw new Error("invalid occurrence requirement");
			let count = 0;
			for (const _match of stdout.matchAll(new RegExp(expect.pattern, "g"))) {
				if (++count >= expect.count) return undefined;
			}
			return `found ${count} occurrences, need ${expect.count}`;
		}
		case "max_duration_ms":
			return durationMs <= expect.ms ? undefined : `${durationMs}ms exceeds ${expect.ms}ms`;
		default:
			throw new Error("unsupported expectation");
	}
}

function skipped(check: CommandCheck, failureReason: string, status: "not_run" | "error" = "not_run"): CheckRun {
	return {
		checkId: check.id,
		name: check.name,
		status,
		failureReason,
		startedAt: new Date().toISOString(),
		durationMs: 0,
	};
}

function preflight(check: CommandCheck): CheckRun | undefined {
	if (check.kind === "manual") return skipped(check, "manual review requires human approval");
	if (!check.command?.trim()) return skipped(check, "empty command", "error");
}

function processOptions(check: CommandCheck, workspace: string) {
	return {
		cwd: check.cwd ? `${workspace}/${check.cwd}` : workspace,
		env: { ...process.env, ...check.env, CI: process.env.CI ?? "1" },
	};
}

interface Execution {
	startedAt: string;
	started: number;
	stdout: string;
	stderr: string;
	code: number | null;
	error?: string;
}

function finishCheck(check: CommandCheck, options: CheckOptions, execution: Execution): CheckRun {
	const { startedAt, started, stdout, stderr, code } = execution;
	const durationMs = Math.round(performance.now() - started);
	let error = execution.error;
	let failureReason: string | undefined;
	if (!error && code !== null) {
		try {
			failureReason = matchesExpectation(check, code, stdout, durationMs);
		} catch {
			error = "invalid check expectation";
		}
	}
	if (code === null && !error) error = "process ended without an exit code";
	const combined = stdout + stderr;
	const truncated = truncateOutput(combined, options.truncation ?? { maxLines: 400, maxBytes: 32_000 });
	const artifact = options.artifacts && truncated.truncated ? options.artifacts.put(combined) : undefined;
	return {
		checkId: check.id,
		name: check.name,
		status: error ? "error" : failureReason ? "failed" : "passed",
		exitCode: code ?? undefined,
		durationMs,
		artifact: artifact?.id,
		outputHead: truncated.head.split("\n").slice(0, 40).join("\n"),
		outputTail: truncated.tail.split("\n").slice(-20).join("\n"),
		truncated: truncated.truncated,
		startedAt,
		failureReason: error ?? failureReason,
	};
}

export function runCheck(check: CommandCheck, workspace: string, options: CheckOptions = {}): CheckRun {
	const refused = preflight(check);
	if (refused) return refused;
	const startedAt = new Date().toISOString();
	const started = performance.now();
	const timeout = check.timeoutMs ?? options.timeoutMs ?? 300_000;
	try {
		const result = spawnSync("bash", ["-o", "pipefail", "-lc", check.command], {
			...processOptions(check, workspace),
			timeout,
			killSignal: "SIGKILL",
			encoding: "utf8",
			maxBuffer: MAX_BYTES,
		});
		const error =
			result.error && "code" in result.error && result.error.code === "ETIMEDOUT"
				? `timed out after ${timeout}ms`
				: (result.error?.message ?? (result.signal ? `terminated by ${result.signal}` : undefined));
		return finishCheck(check, options, {
			startedAt,
			started,
			stdout: result.stdout ?? "",
			stderr: result.stderr ?? "",
			code: result.status,
			error,
		});
	} catch {
		return skipped(check, "could not execute check", "error");
	}
}

export async function runCheckAsync(
	check: CommandCheck,
	workspace: string,
	options: CheckOptions & { signal?: AbortSignal } = {},
): Promise<CheckRun> {
	const refused = preflight(check);
	if (refused) return refused;
	if (options.signal?.aborted) return skipped(check, "interrupted", "error");
	const startedAt = new Date().toISOString();
	const started = performance.now();
	const timeout = check.timeoutMs ?? options.timeoutMs ?? 300_000;
	let child: ChildProcessByStdio<null, Readable, Readable>;
	try {
		child = spawn("bash", ["-o", "pipefail", "-lc", check.command], {
			...processOptions(check, workspace),
			stdio: ["ignore", "pipe", "pipe"],
			detached: process.platform !== "win32",
		});
	} catch {
		return skipped(check, "could not execute check", "error");
	}
	const execution: Execution = { startedAt, started, stdout: "", stderr: "", code: null };
	const kill = (reason: string) => {
		if (execution.error) return;
		execution.error = reason;
		try {
			if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
			else child.kill("SIGKILL");
		} catch {
			child.kill("SIGKILL");
		}
	};
	const timer = setTimeout(() => kill(`timed out after ${timeout}ms`), timeout);
	const onAbort = () => kill("interrupted");
	options.signal?.addEventListener("abort", onAbort, { once: true });
	for (const stream of ["stdout", "stderr"] as const) {
		let bytes = 0;
		child[stream].setEncoding("utf8").on("data", (chunk: string) => {
			bytes += Buffer.byteLength(chunk);
			if (bytes > MAX_BYTES) kill("check output exceeded capture limit");
			else execution[stream] += chunk;
		});
	}
	await new Promise<void>((resolve) => {
		child.once("error", (err) => {
			execution.error ??= err.message;
		});
		child.once("close", (code, signal) => {
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			if (signal) execution.error ??= `terminated by ${signal}`;
			execution.code = code;
			resolve();
		});
	});
	return finishCheck(check, options, execution);
}

// Capture the approved recipe and the tree before any commands run. A check
// that changes the tree invalidates the run, even if a later one could undo it.
function beginGate(options: RunGateOptions) {
	const startedAt = new Date().toISOString();
	const hash = treeHash(options.workspace);
	const gate = structuredClone(options.gate);
	const digest = gateDigest(gate);
	const checks = gate.checks.filter(
		(check) =>
			(options.includeHoldout || check.visibility === "visible") &&
			(!options.only || options.only.includes(check.id) || options.only.includes(check.name)),
	);
	const checkOptions = {
		timeoutMs: options.defaultTimeoutMs,
		artifacts: options.artifacts,
		truncation: options.truncation,
	};
	const visible: CheckRun[] = [];
	const holdout: CheckRun[] = [];
	let invalid = hash ? "" : "could not read candidate tree";
	if (!scriptsMatch(options.workspace, gate.integrity.scriptInputs))
		invalid = "a gate script or its test entrypoint changed after compilation";

	function record(check: CommandCheck, run: CheckRun, onCheck?: (run: CheckRun) => void) {
		if (!invalid && treeHash(options.workspace) !== hash) {
			invalid = "candidate tree changed or became unreadable during a check";
			run.status = "error";
			run.failureReason = invalid;
		}
		(check.visibility === "holdout" ? holdout : visible).push(run);
		// Callback code must neither edit evidence nor change the next check's inputs.
		if (onCheck) {
			onCheck({ ...run });
			if (!invalid && treeHash(options.workspace) !== hash) invalid = "candidate tree changed between checks";
		}
	}
	function finish(cancelled = false): GateResult {
		if (cancelled) invalid = "verification interrupted";
		if (gateDigest(options.gate) !== digest) invalid = "gate definition changed during verification";
		const invariantViolations = invalid ? [] : checkInvariants(gate, options.workspace, options.baseCommit);
		if (
			!invalid &&
			gate.invariants.some((rule) => rule.kind === "command_passes") &&
			treeHash(options.workspace) !== hash
		) {
			invalid = "candidate tree changed during an invariant";
		}
		const integrity = invalid
			? failedInspection(invalid)
			: monitorIntegrity(gate, options.workspace, options.baseCommit);
		const runs = [...visible, ...holdout];
		const successes = runs.filter((run) => run.status === "passed").length;
		const passed =
			runs.length > 0 && successes === runs.length && invariantViolations.length === 0 && integrity.clean;
		return {
			gateId: gate.id,
			gateVersion: gate.version,
			gateDigest: digest,
			treeHash: hash,
			startedAt,
			finishedAt: new Date().toISOString(),
			visible,
			holdout,
			invariantViolations,
			integrity,
			passed,
			passRatio: runs.length === 0 ? 0 : successes / runs.length,
		};
	}
	return {
		checks,
		checkOptions,
		record,
		finish,
		get invalid() {
			return invalid;
		},
	};
}

export function runGate(options: RunGateOptions): GateResult {
	const state = beginGate(options);
	for (const check of state.checks) {
		const run = state.invalid
			? skipped(check, state.invalid)
			: runCheck(check, options.workspace, state.checkOptions);
		state.record(check, run);
	}
	return state.finish();
}

/** Checks run sequentially because suites often share ports and caches. */
export async function runGateAsync(
	options: RunGateOptions & { signal?: AbortSignal; onCheck?: (run: CheckRun) => void },
): Promise<GateResult> {
	const { workspace, signal, onCheck } = options;
	const state = beginGate({ ...options });
	for (const check of state.checks) {
		const run = state.invalid
			? skipped(check, state.invalid)
			: await runCheckAsync(check, workspace, { ...state.checkOptions, signal });
		state.record(check, run, onCheck);
	}
	return state.finish(signal?.aborted);
}

/** A one-paragraph human summary of a gate result. */
export function describeResult(result: GateResult): string {
	const runs = [...result.visible, ...result.holdout];
	const failed = runs.filter((run) => run.status !== "passed");
	const verdict = runs.length === 0 || !result.integrity.clean ? "UNVERIFIED" : result.passed ? "PASSED" : "FAILED";
	const lines = [
		`${verdict} on tree ${result.treeHash.slice(0, 12) || "unavailable"}`,
		`${runs.length - failed.length}/${runs.length} checks passed`,
	];
	for (const run of failed) lines.push(`- ${run.name}: ${run.failureReason ?? run.status}`);
	for (const violation of result.invariantViolations) lines.push(`- invariant violated: ${violation.detail}`);
	for (const path of result.integrity.protectedTouched) lines.push(`- protected path changed: ${path}`);
	for (const finding of result.integrity.suspicious)
		if (finding.severity === "critical") lines.push(`- integrity: ${finding.kind} (${finding.detail})`);
	return lines.join("\n");
}
