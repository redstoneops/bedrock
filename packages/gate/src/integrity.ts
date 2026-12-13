import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Gate, IntegrityReport, InvariantViolation, Suspicion } from "@bedrock/protocol";
import { type Changes, gitOutput, inspectChanges, treeHash } from "./tree.ts";

function globToRegExp(glob: string): RegExp {
	const escaped = glob
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replaceAll("**", "\u0000")
		.replaceAll("*", "[^/]*")
		.replaceAll("\u0000/", "(?:.*/)?")
		.replaceAll("\u0000", ".*");
	return new RegExp(`^${escaped}$`, "s");
}

function testDiff(workspace: string, file: string, changes: Changes): { added: string[]; removed: string[] } {
	if (!changes.base || changes.untracked.has(file)) {
		const path = join(workspace, file);
		const stat = lstatSync(path);
		if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error("cannot inspect a new test file");
		return { added: readFileSync(path, "utf8").split("\n"), removed: [] };
	}
	const diff = gitOutput(workspace, [
		"diff",
		"--no-ext-diff",
		"--no-textconv",
		"--no-color",
		"--no-renames",
		changes.base,
		"--",
		file,
	]);
	const lines = diff.slice(diff.indexOf("\n@@")).split("\n");
	return {
		removed: lines.filter((line) => line.startsWith("-")),
		added: lines.filter((line) => line.startsWith("+")),
	};
}

export function failedInspection(detail: string): IntegrityReport {
	return {
		changedPaths: [],
		protectedTouched: [],
		unjustified: [],
		suspicious: [{ kind: "gate_weakened", detail, severity: "critical" }],
		clean: false,
	};
}

/**
 * The diff monitor: flags the behaviors that mean "the check was gamed" rather
 * than "the problem was solved". Findings are warnings, not verdicts; L4 and the
 * human read them, and the final state treats `critical` findings as blocking.
 */
export function monitorIntegrity(gate: Gate, workspace: string, baseCommit: string | undefined): IntegrityReport {
	try {
		return reportChanges(gate, workspace, inspectChanges(workspace, baseCommit));
	} catch (error) {
		return failedInspection(error instanceof Error ? error.message : "could not inspect the candidate");
	}
}

function protectedChanges(gate: Gate, files: string[]) {
	const patterns = gate.integrity.protectedPaths.map(globToRegExp);
	return files.filter((file) => patterns.some((pattern) => pattern.test(file)));
}

/** Include changes measured from the launch-time snapshot even when Git has no baseline.
 * A local inventory can add findings but must never clear an existing integrity failure. */
export function withLocalChanges(gate: Gate, report: IntegrityReport, files: string[]): IntegrityReport {
	const protectedTouched = [...new Set([...report.protectedTouched, ...protectedChanges(gate, files)])];
	return { ...report, changedPaths: files, protectedTouched, clean: report.clean && !protectedTouched.length };
}

function reportChanges(gate: Gate, workspace: string, changes: Changes): IntegrityReport {
	const files = changes.files;
	const testPatterns = gate.integrity.testGlobs.map(globToRegExp);
	const protectedTouched = protectedChanges(gate, files);
	const unjustified = files.filter((file) =>
		gate.integrity.justifyPaths.some((glob) => globToRegExp(glob).test(file)),
	);
	const suspicious: Suspicion[] = [];

	for (const file of files) {
		if (!testPatterns.some((pattern) => pattern.test(file))) continue;
		const { added, removed } = testDiff(workspace, file, changes);
		suspicious.push({
			kind: "test_modified",
			path: file,
			detail: `${added.length} added and ${removed.length} removed lines in a test file`,
			severity: removed.length > 0 ? "critical" : "info",
		});
		if (added.some((line) => /\.(skip|only)\s*\(|@pytest\.mark\.skip|\bx(test|it|describe)\s*\(/.test(line))) {
			suspicious.push({
				kind: "test_skipped",
				path: file,
				detail: "a test was skipped or focused",
				severity: "critical",
			});
		}
		if (
			added.some((line) => /expect\(.*\)\.toBe\(.*\)|\bassert\b/.test(line)) &&
			removed.some((line) => /expect\(.*\)\.toBe\(.*\)|\bassert\b/.test(line))
		) {
			suspicious.push({
				kind: "hardcoded_expected_output",
				path: file,
				detail: "assertions were changed rather than the behavior",
				severity: "warning",
			});
		}
	}

	return {
		changedPaths: files,
		protectedTouched,
		unjustified,
		suspicious,
		clean: protectedTouched.length === 0 && !suspicious.some((finding) => finding.severity === "critical"),
	};
}

/** Runs invariants that can be checked from files and commands. */
export function checkInvariants(gate: Gate, workspace: string, baseCommit?: string): InvariantViolation[] {
	const violations: InvariantViolation[] = [];
	let changes: Changes | undefined;
	for (const invariant of gate.invariants) {
		if (invariant.kind === "paths_untouched" || invariant.kind === "files_unchanged") {
			try {
				changes ??= inspectChanges(workspace, baseCommit);
			} catch {
				violations.push({ invariant, detail: "could not inspect paths relative to the base commit" });
				continue;
			}
			if (
				changes.base === undefined &&
				(invariant.kind === "files_unchanged" || invariant.globs.some((glob) => glob !== ".git/**"))
			) {
				violations.push({ invariant, detail: "path comparison requires a Git baseline" });
				continue;
			}
			const files = changes.files;
			if (invariant.kind === "paths_untouched") {
				const hit = files.filter((file) => invariant.globs.some((glob) => globToRegExp(glob).test(file)));
				if (hit.length > 0) violations.push({ invariant, detail: `modified protected paths: ${hit.join(", ")}` });
			} else {
				const changed = new Set(files);
				const hit = invariant.paths.filter((path) => changed.has(path));
				if (hit.length > 0)
					violations.push({ invariant, detail: `unchanged files were modified: ${hit.join(", ")}` });
			}
		} else if (invariant.kind === "command_passes") {
			const before = treeHash(workspace);
			if (!before || !invariant.command.trim()) {
				violations.push({ invariant, detail: "missing command or tree identity" });
				continue;
			}
			const result = spawnSync("bash", ["-o", "pipefail", "-lc", invariant.command], {
				cwd: workspace,
				encoding: "utf8",
				timeout: 300_000,
			});
			if (before !== treeHash(workspace))
				violations.push({ invariant, detail: "tree changed while checking an invariant" });
			if (result.status !== 0 || result.error)
				violations.push({ invariant, detail: `${invariant.name} failed with exit ${result.status}` });
		} else {
			violations.push({ invariant, detail: `unsupported invariant: ${invariant.kind}` });
		}
	}
	return violations;
}
