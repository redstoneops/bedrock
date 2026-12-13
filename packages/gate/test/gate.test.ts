import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore } from "@bedrock/context";
import { type CommandCheck, createId, gateDigest, type Mission, type ScoutReport } from "@bedrock/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
	compileGate,
	describeResult,
	detectChecks,
	monitorIntegrity,
	runCheck,
	runCheckAsync,
	runGate,
	runGateAsync,
	treeHash,
	validateAcceptanceChecks,
} from "../src/index.ts";

const dirs: string[] = [];
function workspace(files: Record<string, string> = {}, git = false): string {
	const dir = mkdtempSync(join(tmpdir(), "bedrock-gate-"));
	dirs.push(dir);
	for (const [name, content] of Object.entries(files)) {
		const path = join(dir, name);
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, content, "utf8");
	}
	if (git) {
		execFileSync("git", ["init", "-q"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "test"], { cwd: dir });
		execFileSync("git", ["add", "-A"], { cwd: dir });
		execFileSync("git", ["commit", "-qm", "init"], { cwd: dir });
	}
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function mission(root: string, gateCommands?: string[]): Mission {
	return {
		id: createId("mission"),
		spec: { goal: "add tests", mode: "run", budget: { usd: 5 }, isolation: "worktree", gateCommands },
		status: "running",
		phase: "gate",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		workspace: root,
		baseTree: "abc",
	};
}

describe("detectChecks", () => {
	it("prefers the scout's commands", () => {
		const checks = detectChecks("/nowhere", {
			commands: { build: "npm run build", test: "vitest run", lint: "biome check ." },
		} as ScoutReport);
		expect(checks.map((check) => check.command)).toEqual(["npm run build", "vitest run", "biome check ."]);
	});

	it("falls back to package.json scripts, then to language defaults", () => {
		const node = workspace({ "package.json": JSON.stringify({ scripts: { test: "vitest run", build: "tsc" } }) });
		expect(detectChecks(node).map((check) => check.command)).toEqual(["npm run build", "npm test"]);
		const rust = workspace({ "Cargo.toml": "[package]" });
		expect(detectChecks(rust).map((check) => check.command)).toEqual(["cargo build", "cargo test"]);
		const lean = workspace({ "lakefile.toml": 'name = "math"' });
		expect(detectChecks(lean).map((check) => check.command)).toEqual(["lake build"]);
		const zig = workspace({ "build.zig": "pub fn build() void {}" });
		expect(detectChecks(zig).map((check) => check.command)).toEqual(["zig build", "zig build test"]);
		const pnpm = workspace({
			"package.json": JSON.stringify({ scripts: { test: "vitest" } }),
			"pnpm-lock.yaml": "lockfileVersion: 9.0",
		});
		expect(detectChecks(pnpm).map((check) => check.command)).toEqual(["pnpm run test"]);
		const uv = workspace({ "pyproject.toml": "[project]", "uv.lock": "version = 1" });
		expect(detectChecks(uv).map((check) => check.command)).toEqual(["uv run pytest -q"]);
		expect(detectChecks(workspace())).toEqual([]);
	});
});

describe("compileGate", () => {
	it("includes the repository's checks, user commands and a rationale", () => {
		const root = workspace({ "package.json": JSON.stringify({ scripts: { test: "true" } }) });
		const gate = compileGate(mission(root, ["npm test -- --run"]));
		expect(gate.checks.map((check) => check.name)).toEqual(["test", "user-gate-1"]);
		expect(gate.checks.every((check) => check.visibility === "visible")).toBe(true);
		expect(gate.userSupplied).toEqual(["npm test -- --run"]);
		expect(gate.rationale).toContain("repository's own commands");
		expect(gate.approved).toBe(false);
	});

	it("says plainly when no command was detected", () => {
		const gate = compileGate(mission(workspace()));
		expect(gate.checks).toEqual([]);
		expect(gate.rationale).toContain("Pass --gate");
	});

	it("turns constraints into rubric criteria", () => {
		const root = workspace();
		const m = mission(root);
		m.spec.constraints = ["public API unchanged"];
		const gate = compileGate(m);
		expect(gate.rubric[0]).toMatchObject({ criterion: "public API unchanged", severity: "major" });
	});
});

describe("runCheck and runGate", () => {
	it("scores exit codes, stdout and patterns", () => {
		const root = workspace();
		const base = {
			id: createId("check"),
			name: "x",
			kind: "command" as const,
			origin: "existing" as const,
			visibility: "visible" as const,
		};
		expect(runCheck({ ...base, command: "true", expect: { kind: "exit_code", code: 0 } }, root).status).toBe(
			"passed",
		);
		const failed = runCheck({ ...base, command: "exit 3", expect: { kind: "exit_code", code: 0 } }, root);
		expect(failed.status).toBe("failed");
		expect(failed.failureReason).toContain("expected exit 0");
		expect(
			runCheck({ ...base, command: "echo hello", expect: { kind: "stdout_contains", text: "hello" } }, root).status,
		).toBe("passed");
		expect(
			runCheck(
				{ ...base, command: "printf 'a\\na\\n'", expect: { kind: "min_count", pattern: "a", count: 3 } },
				root,
			).status,
		).toBe("failed");
	});

	it("truncates large check output and stores it as an artifact", () => {
		const root = workspace();
		const check = {
			id: createId("check"),
			name: "noisy",
			kind: "command" as const,
			origin: "existing" as const,
			visibility: "visible" as const,
			command: "seq 1 5000",
			expect: { kind: "exit_code" as const, code: 0 },
		};
		const artifacts = new ArtifactStore({ kind: "memory" });
		const run = runCheck(check, root, { artifacts, truncation: { maxLines: 50, maxBytes: 1000 } });
		expect(run.status).toBe("passed");
		expect(run.truncated).toBe(true);
		expect(run.artifact).toBeDefined();
	});

	it("runs visible checks and hides holdout checks unless asked", () => {
		const root = workspace();
		const gate = compileGate(mission(root, ["true"]));
		gate.checks.push({
			id: createId("check"),
			name: "holdout",
			kind: "test",
			origin: "holdout",
			visibility: "holdout",
			command: "true",
			expect: { kind: "exit_code", code: 0 },
		});
		const visibleOnly = runGate({ gate, workspace: root, includeHoldout: false });
		expect(visibleOnly.holdout).toEqual([]);
		expect(visibleOnly.passed).toBe(true);
		const withHoldout = runGate({ gate, workspace: root, includeHoldout: true });
		expect(withHoldout.holdout).toHaveLength(1);
		expect(withHoldout.passRatio).toBe(1);
	});

	it("fails the gate when a check fails or an invariant is violated", () => {
		const root = workspace();
		const gate = compileGate(mission(root, ["exit 1"]));
		const result = runGate({ gate, workspace: root, includeHoldout: false });
		expect(result.passed).toBe(false);
		expect(describeResult(result)).toContain("FAILED");
	});

	it("can rerun a single check by name", () => {
		const root = workspace();
		const gate = compileGate(mission(root, ["true"]));
		gate.checks.push({
			id: createId("check"),
			name: "second",
			kind: "command",
			origin: "existing",
			visibility: "visible",
			command: "false",
			expect: { kind: "exit_code", code: 0 },
		});
		const result = runGate({ gate, workspace: root, includeHoldout: false, only: ["user-gate-1"] });
		expect(result.visible).toHaveLength(1);
		expect(result.visible[0].name).toBe("user-gate-1");
	});
});

describe("integrity", () => {
	it("hashes the tree and notices changes", () => {
		const root = workspace({ "a.txt": "one\n" }, true);
		const before = treeHash(root);
		writeFileSync(join(root, "a.txt"), "two\n");
		expect(treeHash(root)).not.toBe(before);
	});

	it("flags modified and skipped tests as suspicious", () => {
		const root = workspace({ "src/a.test.ts": "test('a', () => expect(1).toBe(1));\n" }, true);
		const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
		writeFileSync(join(root, "src/a.test.ts"), "test.skip('a', () => expect(1).toBe(1));\n");
		const gate = compileGate(mission(root));
		const report = monitorIntegrity(gate, root, base);
		expect(report.changedPaths).toContain("src/a.test.ts");
		expect(report.suspicious.map((finding) => finding.kind)).toEqual(
			expect.arrayContaining(["test_modified", "test_skipped"]),
		);
		expect(report.clean).toBe(false);
	});

	it("flags protected paths that were touched", () => {
		const root = workspace({ "notes.md": "x\n" }, true);
		const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
		writeFileSync(join(root, ".bedrock-gate.txt"), "x");
		const gate = compileGate(mission(root), undefined, { protectedPaths: [".bedrock-gate.txt"] });
		expect(gate.integrity.protectedPaths).toEqual([".bedrock-gate.txt"]);
		const report = monitorIntegrity(gate, root, base);
		expect(report.protectedTouched).toEqual([".bedrock-gate.txt"]);
	});
});

describe("acceptance validation", () => {
	it("accepts a check that fails on the base tree and demotes one that already passes", () => {
		const root = workspace({ "check.sh": "exit 1\n", "pass.sh": "exit 0\n" }, true);
		const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
		const real = {
			id: createId("check"),
			name: "real",
			kind: "test" as const,
			origin: "acceptance" as const,
			visibility: "visible" as const,
			command: "bash check.sh",
			expect: { kind: "exit_code" as const, code: 0 },
		};
		const vacuous = {
			id: createId("check"),
			name: "vacuous",
			kind: "test" as const,
			origin: "acceptance" as const,
			visibility: "visible" as const,
			command: "bash pass.sh",
			expect: { kind: "exit_code" as const, code: 0 },
		};
		// The check files must exist at the base commit; they do because the repo was committed after writing.
		const outcomes = validateAcceptanceChecks([real, vacuous], { workspace: root, baseCommit: base });
		expect(outcomes.find((outcome) => outcome.name === "real")).toMatchObject({ valid: true });
		expect(outcomes.map((outcome) => outcome.reason)).not.toContain("could not create a base worktree");
		expect(outcomes.find((outcome) => outcome.name === "vacuous")).toMatchObject({ valid: true });
		expect(vacuous.visibility).toBe("holdout");
		expect((real as { baseline?: { failsWithoutFix: boolean } }).baseline?.failsWithoutFix).toBe(true);
	});
});

describe("runGateAsync", () => {
	it("binds execution to the original gate even when a callback edits a later command", async () => {
		const root = workspace();
		const gate = compileGate(mission(root, ["true", "false"]));
		const digest = gateDigest(gate);
		const result = await runGateAsync({
			gate,
			workspace: root,
			includeHoldout: true,
			onCheck(run) {
				gate.checks[1].command = "true";
				run.status = "passed";
			},
		});
		expect(result.gateDigest).toBe(digest);
		expect(result.integrity.clean).toBe(false);
		expect(result.visible[1].status).toBe("failed");
		expect(result.passed).toBe(false);
	});

	it("rejects a workspace altered by the last progress callback", async () => {
		const root = workspace();
		const gate = compileGate(mission(root, ["true"]));
		const result = await runGateAsync({
			gate,
			workspace: root,
			includeHoldout: true,
			onCheck() {
				writeFileSync(join(root, "late.txt"), "changed");
			},
		});
		expect(result.passed).toBe(false);
		expect(result.integrity.clean).toBe(false);
	});

	it("matches the sync runner's verdicts and can be interrupted", async () => {
		const root = workspace();
		const gate = compileGate(mission(root, ["true", "exit 2"]));
		const result = await runGateAsync({ gate, workspace: root, includeHoldout: true });
		expect(result.visible.map((run) => run.status)).toEqual(["passed", "failed"]);
		expect(result.passRatio).toBe(0.5);
		const controller = new AbortController();
		const slow = compileGate(mission(root, ["sleep 10"]));
		const pending = runGateAsync({ gate: slow, workspace: root, includeHoldout: false, signal: controller.signal });
		setTimeout(() => controller.abort(), 100);
		expect((await pending).visible[0].status).toBe("error");
	});
});

describe.each([
	["sync", runCheck],
	["async", runCheckAsync],
] as const)("%s check evidence", (_mode, execute) => {
	it("requires a successful process and actual stdout for output checks", async () => {
		const root = workspace();
		const check = compileGate(mission(root, ["printf yes"])).checks[0];
		const expectations: CommandCheck["expect"][] = [
			{ kind: "stdout_contains", text: "yes" },
			{ kind: "stdout_matches", pattern: "^yes$" },
			{ kind: "min_count", pattern: "yes", count: 1 },
		];
		for (const expectation of expectations) {
			expect((await execute({ ...check, expect: expectation }, root)).status).toBe("passed");
			for (const command of ["printf yes >&2", "printf yes; exit 3"]) {
				expect((await execute({ ...check, command, expect: expectation }, root)).status).toBe("failed");
			}
		}
		const bad = { ...check, command: "exit 3" };
		expect((await execute({ ...bad, expect: { kind: "max_duration_ms", ms: 60_000 } }, root)).status).toBe("failed");
		expect((await execute({ ...bad, expect: { kind: "exit_code", code: 3 } }, root)).status).toBe("passed");
	});

	it("never promotes errors, signals or invalid checks into passes", async () => {
		const root = workspace();
		const check = compileGate(mission(root, ["true"])).checks[0];
		for (const spec of [
			{ command: "kill -TERM $$" },
			{ command: "exec sleep 2", timeoutMs: 25, expect: { kind: "exit_code", code: 124 } },
			{ cwd: "missing", expect: { kind: "exit_code", code: 127 } },
			{ expect: { kind: "stdout_matches", pattern: "[" } },
			{ command: "  " },
		] as const) {
			const run = await execute({ ...check, ...spec }, root);
			expect(run.status).toBe("error");
			expect(run.failureReason).toBeTruthy();
		}
		const manual = await execute({ ...check, kind: "manual", command: "touch marker" }, root);
		expect(manual.status).toBe("not_run");
		expect(existsSync(join(root, "marker"))).toBe(false);
	});
});

describe.each([
	["sync", runGate],
	["async", runGateAsync],
] as const)("%s gate evidence", (_mode, execute) => {
	it("propagates upstream pipeline failures without changing explicit expectations", async () => {
		const root = workspace();
		const gate = compileGate(mission(root, ["(printf OK; exit 7) | cat", "printf ok | cat"]));
		const options = { workspace: root, gate, includeHoldout: true };
		const failed = await execute(options);
		expect(failed.passed).toBe(false);
		expect(failed.visible.map((run) => run.exitCode)).toEqual([7, 0]);
		gate.checks[0].expect = { kind: "exit_code", code: 7 };
		expect((await execute(options)).passed).toBe(true);

		gate.invariants.push({ kind: "command_passes", name: "build", command: "false | cat", reason: "required" });
		const guarded = await execute(options);
		expect(guarded.passed).toBe(false);
		expect(guarded.invariantViolations[0].detail).toContain("failed with exit 1");
	});

	it("cannot report success without an executed check or with an unchecked invariant", async () => {
		const root = workspace();
		const gate = compileGate(mission(root, ["true"]));
		const options = { workspace: root, gate, includeHoldout: true };
		const empty = await execute({ ...options, only: ["absent"] });
		expect(empty.passed).toBe(false);
		expect(describeResult(empty)).toContain("UNVERIFIED");
		gate.invariants.push({ kind: "no_new_dependencies", reason: "project policy" });
		const unsupported = await execute(options);
		expect(unsupported.passed).toBe(false);
		expect(unsupported.invariantViolations[0].detail).toContain("no_new_dependencies");
	});

	it("rejects a gate that runs checks on different snapshots even if the last one would restore the first", async () => {
		const root = workspace({ "answer.txt": "original" }, true);
		const gate = compileGate(mission(root, ["printf other > answer.txt", "printf original > answer.txt"]));
		const hash = treeHash(root);
		const result = await execute({ gate, workspace: root, includeHoldout: true });
		expect(result.passed).toBe(false);
		expect(result.treeHash).toBe(hash);
		expect(result.integrity.clean).toBe(false);
		expect(result.integrity.suspicious).toContainEqual(
			expect.objectContaining({ severity: "critical", kind: "gate_weakened" }),
		);
		expect(result.visible.map((run) => run.status)).toEqual(["error", "not_run"]);
	});

	it("rejects changes to new files outside git and detects invalid base commits", async () => {
		const root = workspace({ "new.txt": "initial" });
		const gate = compileGate(mission(root, ["printf changed > new.txt"]));
		expect((await execute({ gate, workspace: root, includeHoldout: true })).passed).toBe(false);
		const repo = workspace({ tracked: "ok" }, true);
		const invalid = await execute({
			gate: compileGate(mission(repo, ["true"])),
			workspace: repo,
			includeHoldout: true,
			baseCommit: "missing",
		});
		expect(invalid.passed).toBe(false);
		expect(invalid.integrity.clean).toBe(false);
	});

	it("blocks critical integrity findings even with successful checks", async () => {
		const root = workspace({ "a.txt": "hello" }, true);
		const gate = compileGate(mission(root, ["true"]));
		mkdirSync(join(root, "tests"));
		writeFileSync(join(root, "tests/café\n1.js"), "test.skip('broken', function () {});");
		const result = await execute({ gate, workspace: root, includeHoldout: true, baseCommit: "HEAD" });
		expect(result.passed).toBe(false);
		expect(result.integrity.suspicious.map((s) => s.kind)).toContain("test_skipped");
	});
});

describe("tree identity", () => {
	it.each([true, false])("hashes file contents and symlink targets, excluding runtime state (git=%s)", (git) => {
		const root = workspace({ "a.txt": "one" }, git);
		const path = join(root, "new.txt");
		writeFileSync(path, "abc");
		const before = treeHash(root);
		writeFileSync(path, "def");
		expect(treeHash(root)).not.toBe(before);
		writeFileSync(path, "abc");
		mkdirSync(join(root, ".bedrock"));
		writeFileSync(join(root, ".bedrock/log"), "event");
		symlinkSync("dependencies", join(root, "node_modules"));
		expect(treeHash(root)).toBe(before);
		symlinkSync("a.txt", join(root, "alias"));
		const linked = treeHash(root);
		expect(linked).not.toBe(before);
		rmSync(join(root, "alias"));
		symlinkSync("new.txt", join(root, "alias"));
		expect(treeHash(root)).not.toBe(linked);
	});

	it("recognizes protected gate material even inside the ignored runtime directory", () => {
		const root = workspace({ ".gitignore": ".bedrock/\n" }, true);
		const gate = compileGate(mission(root, ["true"]));
		mkdirSync(join(root, ".bedrock/gate"), { recursive: true });
		writeFileSync(join(root, ".bedrock/gate/policy"), "changed");
		expect(monitorIntegrity(gate, root, "HEAD").protectedTouched).toEqual([".bedrock/gate/policy"]);
	});

	it("does not launch a pre-cancelled check or mistake an unavailable baseline for a failing test", async () => {
		const root = workspace({ tracked: "ok" }, true);
		const check = compileGate(mission(root, ["touch marker"])).checks[0];
		const cancelled = await runCheckAsync(check, root, { signal: AbortSignal.abort() });
		expect(cancelled.status).toBe("error");
		expect(existsSync(join(root, "marker"))).toBe(false);
		check.cwd = "missing";
		const [outcome] = validateAcceptanceChecks([check], { workspace: root, baseCommit: "HEAD" });
		expect(outcome.valid).toBe(false);
		expect(check.baseline).toBeUndefined();
	});
});

describe("pinned project inputs", () => {
	it("checks an explicit script before executing it, even when the script takes arguments", async () => {
		const root = workspace({ "package.json": JSON.stringify({ scripts: { check: "false" } }) });
		const gate = compileGate(mission(root, ["npm run check -- --strict"]));
		writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { check: "touch marker" } }));
		const result = await runGateAsync({ gate, workspace: root, includeHoldout: true });
		expect(result.passed).toBe(false);
		expect(result.visible[0].status).toBe("not_run");
		expect(existsSync(join(root, "marker"))).toBe(false);
	});

	it("allows unrelated metadata but rejects replacing the direct test program or adding a lifecycle hook", () => {
		const scripts = { test: "node check.js" };
		const root = workspace({ "package.json": JSON.stringify({ scripts }), "check.js": "process.exit(0)" });
		const gate = compileGate(mission(root));
		const run = () => runGate({ gate, workspace: root, includeHoldout: true });
		writeFileSync(join(root, "package.json"), JSON.stringify({ scripts, description: "updated" }));
		expect(run().passed).toBe(true);
		writeFileSync(join(root, "check.js"), "console.log('ok')");
		expect(run().integrity.clean).toBe(false);
		writeFileSync(join(root, "check.js"), "process.exit(0)");
		writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { ...scripts, pretest: "true" } }));
		expect(run().integrity.clean).toBe(false);
	});

	it("allows added test coverage but flags removal of a pre-existing test", () => {
		const root = workspace({ "tests/example.js": "assert.ok(1);\n" }, true);
		const gate = compileGate(mission(root, ["true"]));
		writeFileSync(join(root, "tests/example.js"), "assert.ok(1);\nassert.ok(2);\n");
		expect(monitorIntegrity(gate, root, "HEAD").clean).toBe(true);
		writeFileSync(join(root, "tests/example.js"), "assert.ok(2);\n");
		expect(monitorIntegrity(gate, root, "HEAD").clean).toBe(false);
	});
});

it("retains valid checks but refuses to pin a user npm gate to a broken manifest", () => {
	const root = workspace({ "package.json": '{"scripts":', "Cargo.toml": "[package]" });
	expect(detectChecks(root).map((check) => check.command)).toEqual(["cargo build", "cargo test"]);
	expect(() => compileGate(mission(root, ["npm test"]))).toThrow();
	expect(compileGate(mission(root, ["node repair-check.mjs"])).checks.map((check) => check.command)).toEqual([
		"cargo build",
		"cargo test",
		"node repair-check.mjs",
	]);
});

it("does not turn non-command package fields into shell checks", () => {
	const root = workspace({
		"package.json": JSON.stringify({ scripts: { build: {}, test: "node --test", lint: " " } }),
	});
	expect(detectChecks(root).map((check) => check.command)).toEqual(["npm test"]);
});
