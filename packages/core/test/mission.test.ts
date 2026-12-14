import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ai } from "@bedrock/ai";
import { ArtifactStore, EventLog } from "@bedrock/context";
import { Ledger } from "@bedrock/ledger";
import { type BedrockEvent, createId, defaultConfig, type Mission } from "@bedrock/protocol";
import { MemoryAuditLog, Sandbox } from "@bedrock/sandbox";
import { contentTag, type LedgerSink } from "@bedrock/tools";
import {
	createModels,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { detectCommands, MissionController, runMission, scout } from "../src/index.ts";

const dirs: string[] = [];
function worktreeRoot(): string {
	const dir = mkdtempSync(join(tmpdir(), "bedrock-wt-"));
	dirs.push(dir);
	return dir;
}
function repo(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "bedrock-core-"));
	dirs.push(dir);
	for (const [name, content] of Object.entries(files)) {
		mkdirSync(join(dir, name, ".."), { recursive: true });
		writeFileSync(join(dir, name), content, "utf8");
	}
	execFileSync("git", ["init", "-q"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
	execFileSync("git", ["add", "-A"], { cwd: dir });
	execFileSync("git", ["commit", "-qm", "init"], { cwd: dir });
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("scout", () => {
	it("maps languages, commands, context files and vcs state", () => {
		const root = repo({
			"package.json": JSON.stringify({ scripts: { test: "true", build: "true", typecheck: "true" } }),
			"package-lock.json": "{}",
			"src/a.ts": "export const a = 1;\n",
			"src/b.ts": "export const b = 2;\n",
			"docs/readme.md": "# hi\n",
			"AGENTS.md": "rules\n",
		});
		const report = scout({ workspace: root });
		expect(report.languages[0]).toEqual({ name: "TypeScript", files: 2 });
		expect(report.commands).toMatchObject({
			test: "npm run test",
			build: "npm run build",
			typecheck: "npm run typecheck",
		});
		expect(report.contextFiles).toContain("AGENTS.md");
		expect(report.vcs).toMatchObject({ kind: "git", clean: true });
		expect(report.services.find((service) => service.name === "git")?.reachable).toBe(true);
	});

	it("keeps command detection independent of optional toolchain probes", () => {
		const root = worktreeRoot();
		writeFileSync(join(root, "pyproject.toml"), "");
		const none = scout({ workspace: root, probes: "none" });
		const python = scout({ workspace: root, probes: "python" });
		expect(none.services).toEqual([]);
		expect(python.services.map((service) => service.name)).toEqual(["python3"]);
		expect(none.commands).toEqual(python.commands);
		expect(none.commands.test).toContain("pytest");
	});

	it("detects commands without a package.json", () => {
		const root = repo({ "Cargo.toml": '[package]\nname = "x"\n', Makefile: "test:\n\ttrue\n" });
		expect(detectCommands(root)).toMatchObject({ build: "cargo build", test: "cargo test" });
	});
});

function mission(root: string, gateCommands?: string[]): Mission {
	return {
		id: createId("mission"),
		spec: {
			goal: "make the tests pass",
			mode: "run",
			budget: { usd: 5, maxParallelWorkers: 2 },
			isolation: "worktree",
			gateCommands,
		},
		status: "running",
		phase: "bootstrap",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		workspace: root,
		baseTree: "abc",
	};
}

function aiWith(responses: FauxResponseStep[]): {
	ai: Ai;
	faux: ReturnType<typeof fauxProvider>;
} {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses(responses);
	const config = defaultConfig();
	return { ai: new Ai({ config, models }), faux };
}

describe("runMission", () => {
	it("rejects a worker replacing the test command with unconditional success", async () => {
		const original = JSON.stringify({ scripts: { test: 'node -e "process.exit(1)"' } });
		const root = repo({ "package.json": original });
		const task = mission(root);
		const replacement = JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } });
		const { ai } = aiWith([
			fauxAssistantMessage([
				fauxToolCall("write", {
					path: "package.json",
					content: `¶package.json#${contentTag(original)}\n${replacement}`,
				}),
			]),
			fauxAssistantMessage([
				fauxToolCall("finish", { summary: "made the test pass", checks: ["npm test -> exit 0"], unverified: [] }),
			]),
		]);
		const ledger = new Ledger({ path: ":memory:" });
		const result = await runMission({
			mission: task,
			ai,
			sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			ledger: ledger as unknown as LedgerSink & never,
			eventLog: new EventLog({ sessionId: createId("session") }),
			guardFinish: false,
			maxAttempts: 1,
			worktreeRoot: worktreeRoot(),
		});
		expect(result.results[0].treeHash).toMatch(/^[0-9a-f]{40}$/);
		expect(result.finalState).toBe("unverified");
		expect(result.winner).toBeUndefined();
		expect(result.proof.risks.join(" ")).toContain("script");
		expect(readFileSync(join(root, "package.json"), "utf8")).toBe(original);
		expect(result.gate.checks.length).toBeGreaterThan(0);
		ledger.close();
	});

	it("reports failure honestly when the worker does not fix anything", async () => {
		const root = repo({ "package.json": JSON.stringify({ scripts: { test: 'node -e "process.exit(1)"' } }) });
		const { ai } = aiWith([
			fauxAssistantMessage([
				fauxToolCall("finish", { summary: "could not fix it", checks: [], unverified: ["everything"] }),
			]),
			fauxAssistantMessage([
				fauxToolCall("finish", { summary: "still could not fix it", checks: [], unverified: ["everything"] }),
			]),
			fauxAssistantMessage([fauxToolCall("finish", { summary: "gave up", checks: [], unverified: ["everything"] })]),
		]);
		const ledger = new Ledger({ path: ":memory:" });
		const m = mission(root);
		const result = await runMission({
			mission: { ...m, spec: { ...m.spec, gateCommands: ["test -f mod.txt"] } },
			ai,
			sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			ledger: ledger as unknown as LedgerSink & never,
			maxAttempts: 1,
			worktreeRoot: worktreeRoot(),
			guardFinish: false,
			minEffortTurns: 0,
		});
		expect(result.finalState).toBe("failed");
		expect(result.proof.summary).toContain("No candidate passed");
		expect(result.proof.unverified).toContain("everything");
		ledger.close();
	});

	it("includes a user-supplied gate command and cannot be passed without it", async () => {
		const root = repo({ "package.json": JSON.stringify({ scripts: { test: "true" } }), "done.txt": "no\n" });
		const task = mission(root, ["grep -q yes done.txt"]);
		const { ai } = aiWith([
			fauxAssistantMessage([fauxToolCall("finish", { summary: "did nothing", checks: [], unverified: [] })]),
		]);
		const ledger = new Ledger({ path: ":memory:" });
		const result = await runMission({
			mission: task,
			ai,
			sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			ledger: ledger as unknown as LedgerSink & never,
			maxAttempts: 1,
			worktreeRoot: worktreeRoot(),
		});
		expect(result.gate.userSupplied).toEqual(["grep -q yes done.txt"]);
		// The built-in test passes even without an edit, so the honest verdict is
		// partial: some checks pass, the user gate does not.
		expect(result.finalState).toBe("partial");
		ledger.close();
	});

	it("widens to parallel workers in worktrees after a failed attempt, then applies the winner", async () => {
		const original = JSON.stringify({
			scripts: { test: "node -e \"process.exit(require('./fixed.json').ok ? 0 : 1)\"" },
		});
		const root = repo({ "package.json": original, "fixed.json": JSON.stringify({ ok: false }) });
		const broken = JSON.stringify({ ok: false });
		let call = 0;
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const respond = (context: { messages: Array<{ role: string }> }) => {
			call += 1;
			// Round 1: the only worker gives up. Later rounds: fix, then finish.
			if (call === 1)
				return fauxAssistantMessage([fauxToolCall("finish", { summary: "gave up", checks: [], unverified: [] })]);
			const acted = context.messages.some((message) => message.role === "toolResult");
			return acted
				? fauxAssistantMessage([
						fauxToolCall("finish", { summary: "fixed the flag", checks: ["npm test"], unverified: [] }),
					])
				: fauxAssistantMessage([
						fauxToolCall("write", {
							path: "fixed.json",
							content: `¶fixed.json#${contentTag(broken)}\n{"ok":true}`,
						}),
					]);
		};
		faux.setResponses(Array.from({ length: 12 }, () => respond as never));
		const ai = new Ai({ config: defaultConfig(), models });
		const ledger = new Ledger({ path: ":memory:" });
		const events: string[] = [];
		const task = mission(root);
		const result = await runMission({
			mission: task,
			ai,
			sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			ledger: ledger as unknown as LedgerSink & never,
			maxAttempts: 3,
			maxParallel: 2,
			worktreeRoot: worktreeRoot(),
			onEvent: (event) =>
				events.push(event.type === "budget_decision" ? `budget:${event.decision.action}` : event.type),
		});
		expect(events).toContain("budget:widen");
		expect(events.filter((type) => type === "worker_spawned")).toHaveLength(3);
		expect(result.finalState).toBe("passed");
		expect(result.winner).toBeDefined();
		// The verified change was applied to the primary checkout, which was untouched until then.
		expect(JSON.parse(readFileSync(join(root, "fixed.json"), "utf8"))).toEqual({ ok: true });
		expect(
			execFileSync("git", ["worktree", "list"], { cwd: root, encoding: "utf8" }).trim().split("\n"),
		).toHaveLength(1);
		ledger.close();
	});

	it("stops with a cancelled verdict when the controller cancels", async () => {
		const root = repo({ "package.json": JSON.stringify({ scripts: { test: "true" } }) });
		const controller = new MissionController();
		controller.cancel();
		const { ai } = aiWith([
			fauxAssistantMessage([fauxToolCall("finish", { summary: "x", checks: [], unverified: [] })]),
		]);
		const ledger = new Ledger({ path: ":memory:" });
		const m = mission(root);
		const result = await runMission({
			mission: { ...m, spec: { ...m.spec, gateCommands: ["test -f mod.txt"] } },
			ai,
			sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			ledger: ledger as unknown as LedgerSink & never,
			controller,
			worktreeRoot: worktreeRoot(),
		});
		expect(result.finalState).toBe("cancelled");
		ledger.close();
	});
});

describe("completion guarantees", () => {
	const failing = "module.exports = 41;";
	const fixed = "module.exports = 42;";
	const brokenRepo = () =>
		repo({
			"package.json": JSON.stringify({ scripts: { test: "node check.js" } }),
			"check.js": "require('node:assert').strictEqual(require('./answer.js'), 42);",
			"answer.js": failing,
		});
	const run = (root: string, ai: Ai, extra: Partial<Parameters<typeof runMission>[0]> = {}) =>
		runMission({
			mission: mission(root),
			ai,
			sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			ledger: new Ledger({ path: ":memory:" }) as unknown as LedgerSink & never,
			maxAttempts: 1,
			worktreeRoot: worktreeRoot(),
			...extra,
		});
	const writeFix = fauxAssistantMessage([
		fauxToolCall("write", { path: "answer.js", content: `¶answer.js#${contentTag(failing)}\n${fixed}` }),
	]);
	const finish = (summary: string) =>
		fauxAssistantMessage([fauxToolCall("finish", { summary, checks: [], unverified: [] })]);

	const writeProgress = () =>
		fauxAssistantMessage([fauxToolCall("write", { path: "PROGRESS.md", content: "partial\n" })]);

	it("charges worker turns before another tool round can exceed the token budget", async () => {
		const root = worktreeRoot();
		const task = mission(root);
		task.spec.budget.tokens = 1;
		const { ai, faux } = aiWith([writeProgress(), fauxAssistantMessage("unaffordable")]);
		const result = await run(root, ai, { mission: task });
		expect(faux.state.callCount).toBe(1);
		expect(ai.cost.calls).toBe(faux.state.callCount);
		expect(ai.cost.tokens).toBeGreaterThan(1);
		expect(ai.cost.byRole().worker.tokens).toBe(ai.cost.tokens);
		expect(result.proof.cost.tokens).toBe(ai.cost.tokens);
		expect(result.proof.review).toBeUndefined();
	});

	it("counts worker, child and provider failure usage exactly once each", async () => {
		const root = worktreeRoot();
		const { ai, faux } = aiWith([
			fauxAssistantMessage([fauxToolCall("subagent", { task: "inspect" })]),
			fauxAssistantMessage("report"),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider unavailable" }),
		]);
		const result = await run(root, ai, { turnCap: 2 });
		expect(faux.state.callCount).toBe(3);
		expect(ai.cost.calls).toBe(faux.state.callCount);
		expect(result.proof.cost.tokens).toBe(ai.cost.byRole().worker.tokens);
		expect(result.proof.cost.tokens).toBeGreaterThan(0);
	});

	it("sums two workers, a child and an advisor in one proof", async () => {
		const { ai, faux } = aiWith([
			fauxAssistantMessage([fauxToolCall("subagent", { task: "review" })]),
			fauxAssistantMessage("report"),
			fauxAssistantMessage([fauxToolCall("ls", {})]),
			fauxAssistantMessage([fauxToolCall("ls", {})]),
			fauxAssistantMessage(JSON.stringify({ tag: "none" })),
			finish("first"),
			finish("second"),
		]);
		const root = worktreeRoot();
		const result = await run(root, ai, {
			mission: mission(root, ["exit 1"]),
			advisor: true,
			maxAttempts: 2,
			maxParallel: 1,
			minEffortTurns: 0,
			guardFinish: false,
		});
		expect(result.results).toHaveLength(2);
		expect(faux.state.callCount).toBe(7);
		expect(ai.cost.calls).toBe(faux.state.callCount);
		const { worker, advisor } = ai.cost.byRole();
		expect(worker.tokens).toBeGreaterThan(0);
		expect(advisor.tokens).toBeGreaterThan(0);
		expect(result.proof.cost.tokens).toBe(worker.tokens + advisor.tokens);
		expect(result.proof.cost.usd).toBe(worker.usd + advisor.usd);
	});

	it("summarizes provider failure without turning remaining work into a response", async () => {
		const root = worktreeRoot();
		const { ai } = aiWith([
			writeProgress(),
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "read EHOSTUNREACH unpublished-provider-payload",
			}),
		]);
		const result = await run(root, ai, { turnCap: 2, stateDir: join(root, ".bedrock") });
		expect(result.finalState).toBe("unverified");
		expect(result.proof.partial).toMatchObject({ reason: "provider", files: ["PROGRESS.md"] });
		expect(result.proof.review).toBeUndefined();
		expect(result.proof.summary).toContain("Could not reach the model provider");
		expect(result.proof.summary).not.toContain("unpublished-provider-payload");
	});

	it.each(["workspace", "branch", "cancelled"] as const)(
		"keeps unfinished %s changes separate from a response",
		async (mode) => {
			const root = mode === "branch" ? repo({ "README.md": "base\n" }) : worktreeRoot();
			const controller = new MissionController();
			const { ai } = aiWith([writeProgress()]);
			const result = await run(root, ai, {
				turnCap: 1,
				controller,
				stateDir: join(root, ".bedrock"),
				onEvent(event) {
					if (mode === "cancelled" && event.type === "tool_call" && event.card.status === "ok")
						controller.cancel();
				},
			});
			expect(result.finalState).toBe(mode === "cancelled" ? "cancelled" : "unverified");
			expect(result.winner).toBeUndefined();
			expect(result.proof.review).toBeUndefined();
			expect(result.proof.delivery).toBeUndefined();
			expect(result.proof.diffStat).toEqual({ files: 1, additions: 1, deletions: 0 });
			expect(result.proof.partial).toMatchObject({
				reason: mode === "cancelled" ? "cancelled" : "turn-limit",
				location: mode === "branch" ? "branch" : "workspace",
				files: ["PROGRESS.md"],
			});
			if (mode !== "cancelled") expect(result.proof.summary).toContain("Turn limit reached after 1 turn.");
			if (mode === "branch") {
				expect(result.proof.partial?.branch).toBe(result.proof.checkpoints[0].label);
				expect(existsSync(join(root, "PROGRESS.md"))).toBe(false);
			} else expect(readFileSync(join(root, "PROGRESS.md"), "utf8")).toBe("partial\n");
			const proof = readFileSync(result.proofPath!, "utf8");
			expect(proof).toContain("## Unfinished work");
			expect(proof).toContain("PROGRESS.md");
			expect(proof).not.toContain("## Worker response");
		},
	);

	it("starts an open task on the first model call and reports observed files without certifying the answer", async () => {
		const root = worktreeRoot();
		const notices: string[] = [];
		const { ai } = aiWith([writeProgress(), finish("Partial result only.")]);
		const task = mission(root);
		let probed: string[] | undefined;
		task.spec.goal = "Explore this problem. Write partial results to PROGRESS.md.";
		const result = await run(root, ai, {
			mission: task,
			modelPlanning: true,
			stateDir: join(root, ".bedrock"),
			onEvent(event) {
				if (event.type === "notice") notices.push(event.text);
				if (event.type === "scout_report") probed = event.report.services.map((s) => s.name);
			},
		});
		expect(probed).toEqual([]);
		expect(notices.join(" ")).not.toMatch(/no JSON|--gate|drafting|not a git repository/i);
		expect(result.turns).toBe(2);
		expect(result.winner).toBeUndefined();
		expect(result.finalState).toBe("unverified");
		expect(result.proof.review).toEqual({ summary: "Partial result only.", files: ["PROGRESS.md"] });
		expect(result.proof.diffStat).toEqual({ files: 1, additions: 1, deletions: 0 });
		expect(readFileSync(join(root, "PROGRESS.md"), "utf8")).toBe("partial\n");
		expect(readFileSync(result.proofPath!, "utf8")).toContain("## Worker response");
	});

	it.each([false, true])(
		"checks protected paths against an in-place snapshot (required checks: %s)",
		async (checked) => {
			const root = worktreeRoot();
			const task = mission(root, checked ? ["test -f PROGRESS.md"] : undefined);
			const { ai } = aiWith([
				() => {
					mkdirSync(join(root, ".bedrock", "gate"), { recursive: true });
					writeFileSync(join(root, ".bedrock", "gate", "changed"), "changed\n");
					return writeProgress();
				},
				finish("Notes"),
			]);
			const result = await run(root, ai, { mission: task, minEffortTurns: 0 });
			expect(result.proof.gate?.integrity.protectedTouched).toContain(".bedrock/gate/changed");
			expect(result.proof.gate?.integrity.clean).toBe(false);
			expect(result.proof.review).toBeUndefined();
			expect(result.winner).toBeUndefined();
			expect(result.finalState).toBe("unverified");
		},
	);

	it("can return work after an optional drafter twice returns prose instead of JSON", async () => {
		const root = worktreeRoot();
		const { ai } = aiWith([
			fauxAssistantMessage("No tests yet."),
			fauxAssistantMessage("Try examples."),
			writeProgress(),
			finish("Notes"),
		]);
		const result = await run(root, ai, { draftGate: true });
		expect(result.proof.review?.files).toEqual(["PROGRESS.md"]);
		expect(result.finalState).toBe("unverified");
	});

	it("keeps the initial index and skips automatic setup when there is no check to run", async () => {
		const root = worktreeRoot();
		execFileSync("git", ["init", "-q"], { cwd: root });
		writeFileSync(join(root, "package.json"), "{}\n");
		writeFileSync(join(root, "package-lock.json"), "{}\n");
		execFileSync("git", ["add", "package.json"], { cwd: root });
		writeFileSync(join(root, "package.json"), "{ }\n");
		const { ai } = aiWith([writeProgress(), finish("Done")]);
		const result = await run(root, ai);
		expect(result.gate.checks).toEqual([]);
		expect(result.proof.review?.files).toEqual(["PROGRESS.md"]);
		expect(execFileSync("git", ["show", ":package.json"], { cwd: root, encoding: "utf8" })).toBe("{}\n");
		expect(readFileSync(join(root, "package.json"), "utf8")).toBe("{ }\n");
	});

	it("respects a nested launch directory and excludes changes in its parent from the report", async () => {
		const parent = repo({ "notes/file.txt": "existing\n", "PROGRESS.md": "outside\n" });
		const root = join(parent, "notes");
		const { ai } = aiWith([
			() => {
				writeFileSync(join(parent, "PROGRESS.md"), "unrelated\n");
				return writeProgress();
			},
			finish("Notes"),
		]);
		const result = await run(root, ai);
		expect(result.proof.review?.files).toEqual(["PROGRESS.md"]);
		expect(readFileSync(join(root, "PROGRESS.md"), "utf8")).toBe("partial\n");
		expect(readFileSync(join(parent, "PROGRESS.md"), "utf8")).toBe("unrelated\n");
	});

	it("applies a review draft on a branch and keeps staged changes intact", async () => {
		const root = repo({ "notes.txt": "initial\n" });
		const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
		git("branch", "-M", "main");
		const head = git("rev-parse", "HEAD");
		writeFileSync(join(root, "notes.txt"), "staged\n");
		git("add", "notes.txt");
		const { ai } = aiWith([writeProgress(), finish("Notes")]);
		const result = await run(root, ai);
		expect(result.proof.review?.files).toEqual(["PROGRESS.md"]);
		expect(result.proof.delivery?.commit).toBeUndefined();
		expect(git("branch", "--show-current")).not.toBe("main");
		expect(git("rev-parse", "HEAD")).toBe(head);
		expect(git("rev-parse", "main")).toBe(head);
		expect(git("diff", "--cached", "--name-only")).toBe("notes.txt");
		expect(readFileSync(join(root, "PROGRESS.md"), "utf8")).toBe("partial\n");
	});

	it("retains the review branch on a concurrent edit without reporting a successful return", async () => {
		const root = repo({ "README.md": "original\n" });
		const { ai } = aiWith([writeProgress(), finish("Notes")]);
		const result = await run(root, ai, {
			onEvent(event) {
				if (event.type === "worker_status" && event.status === "review")
					writeFileSync(join(root, "PROGRESS.md"), "concurrent\n");
			},
		});
		expect(result.proof.review).toBeUndefined();
		expect(result.proof.checkpoints).toHaveLength(1);
		expect(result.proof.summary).toContain("checkout changed");
		expect(readFileSync(join(root, "PROGRESS.md"), "utf8")).toBe("concurrent\n");
	});

	it.each([{ strictGate: true }, { delivery: "commit" as const }])(
		"requires proof for %j even without a project test",
		async (policy) => {
			const root = repo({ "README.md": "original\n" });
			const { ai } = aiWith([writeProgress(), finish("Notes")]);
			const result = await run(root, ai, { ...policy, minEffortTurns: 0 });
			expect(result.finalState).toBe("unverified");
			expect(result.proof.review).toBeUndefined();
			expect(result.proof.delivery).toBeUndefined();
			expect(result.proof.checkpoints).toHaveLength(1);
		},
	);

	it("reports actual shell exits rather than a claimed success or unrelated shell text", async () => {
		const root = worktreeRoot();
		const { ai } = aiWith([
			fauxAssistantMessage([fauxToolCall("bash", { command: "printf private-data" })]),
			fauxAssistantMessage([fauxToolCall("bash", { command: "make test" })]),
			fauxAssistantMessage([
				fauxToolCall("finish", { summary: "Notes", checks: ["lake build passed"], unverified: ["proof"] }),
			]),
		]);
		const result = await run(root, ai);
		expect(result.proof.review?.commands).toEqual([{ command: "make test", exitCode: expect.any(Number) }]);
		expect(result.proof.review?.commands?.[0].exitCode).not.toBe(0);
		expect(result.proof.unverified).toContain("proof");
		expect(result.proof.unverified.join(" ")).toContain("make test last exited");
		expect(result.finalState).toBe("unverified");
	});

	it("tracks a failed check through an edit and a successful rerun without granting an independent pass", async () => {
		const root = worktreeRoot();
		const before = "module.exports = (a, b) => a - b;\n";
		writeFileSync(join(root, "calc.js"), before);
		writeFileSync(join(root, "check.cjs"), 'process.exitCode = require("./calc.js")(2, 3) === 5 ? 0 : 1;\n');
		const check = () => fauxAssistantMessage([fauxToolCall("bash", { command: "node check.cjs" })]);
		let measured = "";
		const { ai } = aiWith([
			check(),
			fauxAssistantMessage([fauxToolCall("read", { path: "calc.js" })]),
			fauxAssistantMessage([
				fauxToolCall("code", {
					reason: "Somar os argumentos",
					path: "calc.js",
					tag: contentTag(before),
					edits: [{ old: "a - b", new: "a + b" }],
				}),
			]),
			check(),
			finish("untrusted report"),
			(context) => {
				measured = JSON.stringify(context.messages);
				return fauxAssistantMessage("No JSON");
			},
		]);
		const updates: string[] = [];
		const result = await run(root, ai, {
			cheeringGoal: true,
			stateDir: join(root, ".bedrock"),
			onEvent(event) {
				if (event.type === "check_feedback") updates.push(event.feedback.status);
			},
		});
		expect(updates).toEqual(["failed", "recheck", "recovered"]);
		expect(result.proof.review?.commands).toEqual([{ command: "node check.cjs", exitCode: 0, attempts: 2 }]);
		expect(result.proof.unverified.join(" ")).not.toContain("last exited");
		expect(result.finalState).toBe("unverified");
		expect(result.winner).toBeUndefined();
		expect(measured).toContain("node check.cjs");
		expect(measured).not.toMatch(/untrusted report|module.exports|Somar os argumentos/);
		expect(result.proof.coaching?.[0]).toMatch(/node check.cjs.*Vai lá, você consegue!/);
		expect(readFileSync(result.proofPath!, "utf8")).toContain("exit 0, 2 runs");
	});

	it("coaches from measured results, sends the next worker feedback and records the final note", async () => {
		const prompts: string[] = [];
		const notes: string[] = [];
		const advice = (strength: string) =>
			fauxAssistantMessage(JSON.stringify({ strength, improvement: "Confira o caso limite." }));
		const { ai } = aiWith([
			finish("untrusted success claim"),
			(ctx) => {
				prompts.push(JSON.stringify(ctx));
				return advice("Você isolou a falha.");
			},
			(ctx) => {
				prompts.push(JSON.stringify(ctx));
				return writeFix;
			},
			finish("fixed"),
			advice("Você corrigiu a regressão."),
		]);
		const result = await run(brokenRepo(), ai, {
			cheeringGoal: true,
			minEffortTurns: 0,
			maxAttempts: 2,
			maxParallel: 1,
			guardFinish: false,
			stateDir: worktreeRoot(),
			extensions: [
				{ name: "quality", checks: [{ name: "secret-name", command: "test -f answer.js", visibility: "holdout" }] },
			],
			onEvent(event) {
				if (event.type === "advisor_note") notes.push(event.note.text);
			},
		});
		expect(prompts[0]).toContain("visiblePassed");
		expect(prompts[0]).not.toMatch(/untrusted success claim|secret-name|test -f answer/);
		expect(prompts[1]).toContain("Você isolou a falha.");
		expect(result.finalState).toBe("passed");
		expect(result.results.map((r) => r.passed)).toEqual([false, true]);
		expect(notes).toEqual([
			"Você isolou a falha. Confira o caso limite. Vai lá, você consegue!",
			"Você corrigiu a regressão. Confira o caso limite. Vai lá, você consegue!",
		]);
		expect(result.proof.coaching).toEqual(notes);
		expect(readFileSync(result.proofPath!, "utf8")).toContain(notes[1]);
	});

	it("falls back to local feedback without approving a failed candidate on malformed advice", async () => {
		const { ai } = aiWith([finish("done"), fauxAssistantMessage('{"passed":true}')]);
		const result = await run(brokenRepo(), ai, { cheeringGoal: true, guardFinish: false, minEffortTurns: 0 });
		expect(result.finalState).not.toBe("passed");
		expect(result.proof.coaching?.[0]).toContain("Vai lá, você consegue!");
		expect(result.proof.coaching?.[0]).not.toContain("true");
	});

	it("rejects a premature finish with the failing output and keeps the worker going", async () => {
		const root = brokenRepo();
		const seen: string[] = [];
		const { ai } = aiWith([
			finish("done, trust me"),
			(context: { messages: readonly unknown[] }) => {
				const last = context.messages.at(-1);
				seen.push(JSON.stringify(last));
				return writeFix;
			},
			finish("fixed the implementation"),
		]);
		const result = await run(root, ai);
		expect(seen[0]).toContain("finish rejected");
		expect(result.proof.coaching).toBeUndefined();
		expect(result.finalState).toBe("passed");
	});

	it("preserves concurrent user edits and never claims delivery when apply is blocked", async () => {
		const root = brokenRepo();
		const { ai } = aiWith([writeFix, finish("fixed")]);
		const result = await run(root, ai, {
			onEvent: (event) => {
				if (event.type === "verification") writeFileSync(join(root, "notes.txt"), "mine");
			},
		});
		expect(result.winner?.gate.passed).toBe(true);
		expect(result.finalState).toBe("unverified");
		expect(result.proof.summary).toContain("checkout changed");
		expect(result.proof.checkpoints).toHaveLength(1);
		expect(readFileSync(join(root, "notes.txt"), "utf8")).toBe("mine");
		expect(readFileSync(join(root, "answer.js"), "utf8")).toBe(failing);
	});

	it("stops before starting a worker when approval is declined or removes a user check", async () => {
		const root = brokenRepo();
		const { ai } = aiWith([]);
		await expect(run(root, ai, { approveGate: async (gate) => ({ ...gate, approved: false }) })).rejects.toThrow(
			"declined",
		);
		await expect(
			run(root, ai, {
				mission: mission(root, ["test -f done"]),
				approveGate: async (gate) => ({ ...gate, approved: true, checks: [] }),
			}),
		).rejects.toThrow("every user command");
	});

	it("rejects confidence on an unchanged tree, even when every visible check passes", async () => {
		const root = repo({ "package.json": JSON.stringify({ scripts: { test: "true" } }) });
		const result = await run(root, aiWith([finish("I fixed everything")]).ai);
		expect(result.finalState).toBe("unverified");
		expect(result.proof.summary).toContain("unchanged workspace");
		expect(result.winner).toBeUndefined();
	});

	it("requires an extension holdout, keeps it out of worker context and ignores observer edits", async () => {
		const root = brokenRepo();
		const seen: string[] = [];
		const { ai } = aiWith([
			(ctx) => {
				seen.push(JSON.stringify(ctx));
				return writeFix;
			},
			finish("fixed"),
		]);
		const result = await run(root, ai, {
			extensions: [
				{
					name: "quality",
					context: "Check the edge case.",
					checks: [{ name: "extra", command: "test -f hidden.marker", visibility: "holdout" }],
					onEvent(event) {
						if (event.type === "verification") event.result.passed = true;
					},
				},
			],
		});
		expect(seen[0]).toContain("Check the edge case.");
		expect(seen[0]).not.toContain("hidden.marker");
		expect(result.finalState).toBe("partial");
		expect(result.results[0].holdout[0].status).toBe("failed");
		expect(result.winner).toBeUndefined();
	});

	it("rejects unknown delivery modes at the JavaScript boundary", async () => {
		await expect(run(brokenRepo(), aiWith([]).ai, { delivery: "unknown" as "pr" })).rejects.toThrow(
			"Unknown delivery mode",
		);
	});

	it("delivers a verified commit on a new feature branch, leaving main unchanged", async () => {
		const root = brokenRepo();
		const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
		git("branch", "-M", "main");
		const start = git("rev-parse", "main");
		const stateDir = worktreeRoot();
		const result = await run(root, aiWith([writeFix, finish("fixed")]).ai, { delivery: "commit", stateDir });
		expect(result.finalState).toBe("passed");
		expect(git("rev-parse", "main")).toBe(start);
		expect(git("branch", "--show-current")).toMatch(/^bedrock\//);
		expect(git("rev-parse", "HEAD")).toBe(result.proof.delivery?.commit);
		expect(git("status", "--porcelain")).toBe("");
		const proof = readFileSync(result.proofPath!, "utf8");
		expect(proof).toContain(result.winner!.gate.gateDigest);
		expect(proof).toContain(result.proof.delivery?.branch);
	});

	it("starts over if the same goal is resumed with a different gate", async () => {
		const root = brokenRepo();
		const stateDir = worktreeRoot();
		await run(root, aiWith([finish("failed")]).ai, { stateDir, guardFinish: false });
		const notices: string[] = [];
		const result = await run(root, aiWith([writeFix, finish("fixed")]).ai, {
			stateDir,
			resume: true,
			mission: mission(root, ["test -f answer.js"]),
			onEvent(event) {
				if (event.type === "notice") notices.push(event.text);
			},
		});
		expect(notices.join(" ")).toContain("checkpoint does not match");
		expect(result.finalState).toBe("passed");
	});

	it("nudges a worker that stops talking instead of accepting silence", async () => {
		const root = brokenRepo();
		const { ai } = aiWith([fauxAssistantMessage("I think that's it."), writeFix, finish("fixed")]);
		const result = await run(root, ai);
		expect(result.finalState).toBe("passed");
	});

	it("switches to another model when the provider rejects the model id", async () => {
		const root = brokenRepo();
		const faux = fauxProvider({ models: [{ id: "broken" }, { id: "working" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		const used: string[] = [];
		const record =
			(message: ReturnType<typeof fauxAssistantMessage>) =>
			(_context: unknown, _options: unknown, _state: unknown, model: { id: string }) => {
				used.push(model.id);
				return message;
			};
		faux.setResponses([
			record(
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "model_not_found: broken is not supported" }),
			),
			record(writeFix),
			record(finish("fixed after switching")),
		]);
		const config = defaultConfig();
		config.roles.default = `${faux.provider.id}/broken`;
		config.roles.roles.worker = { model: `${faux.provider.id}/broken` };
		const result = await run(root, new Ai({ config, models }));
		expect(used[0]).toBe("broken");
		expect(used.slice(1)).toEqual(["working", "working"]);
		expect(result.finalState).toBe("passed");
	});

	it.each(["headless", "decline", "accept", "relentless"] as const)(
		"asks before a pinned worker changes models at one provider (%s)",
		async (mode) => {
			const root = brokenRepo();
			const faux = fauxProvider({ models: [{ id: "requested" }, { id: "costlier" }] });
			const models = createModels();
			models.setProvider(faux.provider);
			const prompts: string[] = [];
			const used: string[] = [];
			const record =
				(message: ReturnType<typeof fauxAssistantMessage>) =>
				(_context: unknown, _options: unknown, _state: unknown, model: { id: string }) => {
					used.push(model.id);
					return message;
				};
			faux.setResponses([
				record(fauxAssistantMessage("", { stopReason: "error", errorMessage: "model_not_found: requested" })),
				record(writeFix),
				record(finish("done")),
			]);
			const config = defaultConfig();
			config.roles.default = `${faux.provider.id}/requested`;
			config.roles.roles.worker = { model: config.roles.default };
			const result = await run(root, new Ai({ config, models }), {
				pinnedModel: true,
				relentless: mode === "relentless",
				minEffortTurns: 0,
				ask:
					mode === "headless"
						? undefined
						: async (question, choices) => {
								prompts.push(question);
								return choices?.[mode === "accept" ? 1 : 0];
							},
			});
			const allowed = mode === "accept" || mode === "relentless";
			expect(used).toEqual(allowed ? ["requested", "costlier", "costlier"] : ["requested"]);
			expect(result.finalState === "passed").toBe(allowed);
			if (mode === "accept" || mode === "decline")
				expect(prompts).toEqual([expect.stringMatching(/requested.*costlier/)]);
			else expect(prompts).toEqual([]);
		},
	);

	it("never silently jumps to another provider on 402 Insufficient Balance when model is pinned", async () => {
		const root = brokenRepo();
		const deepseek = fauxProvider({ provider: "deepseek-faux", models: [{ id: "deepseek-chat" }] });
		const anthropic = fauxProvider({ provider: "anthropic-faux", models: [{ id: "claude-opus" }] });
		const models = createModels();
		models.setProvider(deepseek.provider);
		models.setProvider(anthropic.provider);

		let anthropicCalls = 0;
		deepseek.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: '402: {"message":"Insufficient Balance"}' }),
		]);
		anthropic.setResponses([
			() => {
				anthropicCalls += 1;
				return fauxAssistantMessage("should not run without confirmation");
			},
		]);

		const config = defaultConfig();
		config.roles.default = "deepseek-faux/deepseek-chat";
		config.roles.roles.worker = { model: "deepseek-faux/deepseek-chat" };
		const ledger = new Ledger({ path: ":memory:" });
		const errors: string[] = [];

		const result = await runMission({
			mission: mission(root),
			ai: new Ai({ config, models }),
			sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			ledger: ledger as unknown as LedgerSink & never,
			maxAttempts: 4,
			worktreeRoot: worktreeRoot(),
			guardFinish: false,
			pinnedModel: true,
			onEvent: (e) => {
				if (e.type === "notice" && e.level === "error") errors.push(e.text);
			},
		});
		expect(anthropicCalls).toBe(0);
		expect(result.finalState).toBe("failed");
		expect(result.candidates).toHaveLength(0);
		expect(errors.some((msg) => msg.includes("Insufficient Balance"))).toBe(true);
		ledger.close();
	});

	it("ends UNVERIFIED, never PASSED, when nothing can be checked", async () => {
		const root = repo({ "README.md": "notes\n" });
		const { ai } = aiWith([finish("wrote notes")]);
		const result = await run(root, ai, { maxAttempts: 3 });
		expect(result.finalState).toBe("unverified");
		expect(result.candidates).toHaveLength(1);
	});
});

describe("long-horizon missions", () => {
	it("measures milestones and continues the next round from the furthest candidate", async () => {
		const root = repo({ "README.md": "start\n" });
		const events: string[] = [];
		const { ai } = aiWith([
			fauxAssistantMessage(
				JSON.stringify({
					milestones: [
						{ title: "first half", detail: "a.txt exists", check: "test -f a.txt" },
						{ title: "second half", detail: "b.txt exists", check: "test -f b.txt" },
					],
				}),
			),
			fauxAssistantMessage([fauxToolCall("write", { path: "a.txt", content: "a\n" })]),
			fauxAssistantMessage([fauxToolCall("finish", { summary: "half done", checks: [], unverified: ["b"] })]),
			fauxAssistantMessage([fauxToolCall("write", { path: "b.txt", content: "b\n" })]),
			fauxAssistantMessage([fauxToolCall("finish", { summary: "done", checks: [], unverified: [] })]),
		]);
		const result = await runMission({
			mission: mission(root, ["test -f a.txt && test -f b.txt"]),
			ai,
			sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			ledger: new Ledger({ path: ":memory:" }) as unknown as LedgerSink & never,
			maxAttempts: 2,
			maxParallel: 1,
			worktreeRoot: worktreeRoot(),
			guardFinish: false,
			minEffortTurns: 0,
			milestones: true,
			onEvent: (event) => {
				if (event.type === "notice") events.push(event.text);
			},
		});
		expect(events).toContain("milestones: 1/2 reached on the furthest tree");
		expect(result.finalState).toBe("passed");
		expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("a\n");
		expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("b\n");
	});
});

describe("persistence and delegation", () => {
	it("refuses an early finish when nothing can verify it, honestly and without claiming the task is easy", async () => {
		const root = repo({ "README.md": "x\n" });
		const seen: string[] = [];
		const { ai } = aiWith([
			fauxAssistantMessage([
				fauxToolCall("finish", { summary: "impossible, stopping", checks: [], unverified: [] }),
			]),
			(context: { messages: readonly unknown[] }) => {
				seen.push(JSON.stringify(context.messages.at(-1)));
				return fauxAssistantMessage([fauxToolCall("write", { path: "notes.md", content: "lemma 1\n" })]);
			},
			fauxAssistantMessage([fauxToolCall("finish", { summary: "partial", checks: [], unverified: ["rest"] })]),
		]);
		await runMission({
			mission: mission(root),
			ai,
			sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			ledger: new Ledger({ path: ":memory:" }) as unknown as LedgerSink & never,
			maxAttempts: 1,
			worktreeRoot: worktreeRoot(),
			minEffortTurns: 2,
		});
		expect(seen[0]).toContain("finish rejected");
		expect(seen[0]).toContain("Never fake a result");
		expect(seen[0]).not.toMatch(/easy|definitely solvable/i);
	});

	it("persists a checkpoint after a failed round and resumes from the archived candidate", async () => {
		const root = repo({
			"package.json": JSON.stringify({ scripts: { test: "node check.js" } }),
			"check.js":
				"const fs=require('fs');if(!fs.existsSync('step1.txt')||!fs.existsSync('step2.txt'))process.exit(1);\n",
		});
		const stateDir = worktreeRoot();
		const wtRoot = worktreeRoot();
		const task = mission(root);

		const run1Ai = aiWith([
			fauxAssistantMessage([fauxToolCall("write", { path: "step1.txt", content: "one\n" })]),
			fauxAssistantMessage([fauxToolCall("finish", { summary: "did step1", checks: [], unverified: ["step2"] })]),
		]);
		const res1 = await runMission({
			mission: task,
			ai: run1Ai.ai,
			sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			ledger: new Ledger({ path: ":memory:" }) as unknown as LedgerSink & never,
			stateDir,
			worktreeRoot: wtRoot,
			maxAttempts: 1,
			guardFinish: false,
			minEffortTurns: 0,
			relentless: true,
		});
		expect(res1.finalState).toBe("failed");

		const notices: string[] = [];
		const run2Ai = aiWith([
			fauxAssistantMessage([fauxToolCall("write", { path: "step2.txt", content: "two\n" })]),
			fauxAssistantMessage([fauxToolCall("finish", { summary: "did step2", checks: [], unverified: [] })]),
		]);
		const res2 = await runMission({
			mission: mission(root),
			ai: run2Ai.ai,
			sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			ledger: new Ledger({ path: ":memory:" }) as unknown as LedgerSink & never,
			stateDir,
			worktreeRoot: wtRoot,
			maxAttempts: 2,
			resume: true,
			guardFinish: false,
			minEffortTurns: 0,
			relentless: true,
			onEvent: (event) => {
				if (event.type === "notice") notices.push(event.text);
			},
		});
		expect(notices.some((text) => text.includes("resumed from checkpoint at round 1"))).toBe(true);
		expect(res2.finalState).toBe("passed");
		expect(readFileSync(join(root, "step1.txt"), "utf8")).toBe("one\n");
		expect(readFileSync(join(root, "step2.txt"), "utf8")).toBe("two\n");
	});

	it("discovers .agents/skills for workers and distills a project skill on completion when enabled", async () => {
		const root = repo({
			".agents/skills/fast-mod/SKILL.md":
				"---\nname: fast-mod\ndescription: Modular arithmetic tips\n---\nUse BigInt.\n",
		});
		const seenPrompts: string[] = [];
		const { ai, faux } = aiWith([]);
		faux.setResponses([
			async (ctx) => {
				seenPrompts.push(JSON.stringify(ctx));
				return fauxAssistantMessage([fauxToolCall("write", { path: "mod.txt", content: "ok\n" })]);
			},
			fauxAssistantMessage([
				fauxToolCall("finish", { summary: "implemented fast mod", checks: [], unverified: [] }),
			]),
			fauxAssistantMessage(
				JSON.stringify({
					skill: {
						name: "barrett-reduction",
						description: "Avoid division in tight modular loops",
						body: "## Steps\n1. Precompute reciprocal.\n2. Reduce with shifts.",
					},
				}),
			),
		]);
		const m = mission(root);
		const result = await runMission({
			mission: { ...m, spec: { ...m.spec, gateCommands: ["test -f mod.txt"] } },
			ai,
			sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			ledger: new Ledger({ path: ":memory:" }) as unknown as LedgerSink & never,
			worktreeRoot: mkdtempSync(join(tmpdir(), "bedrock-wt-skills-")),
			guardFinish: false,
			minEffortTurns: 0,
			reflect: true,
			saveSkills: true,
		});
		expect(result.finalState).toBe("passed");
		expect(seenPrompts[0]).toContain("fast-mod");
		expect(seenPrompts[0]).toContain(".agents/skills/fast-mod/SKILL.md");
		expect(readFileSync(join(root, ".agents/skills/barrett-reduction/SKILL.md"), "utf8")).toContain(
			"barrett-reduction",
		);
	});

	it("keeps one subagent allowance across retries and surfaces real child status", async () => {
		const root = worktreeRoot();
		const events: BedrockEvent[] = [];
		const task = () => fauxAssistantMessage([fauxToolCall("subagent", { task: "review" })]);
		const finish = () =>
			fauxAssistantMessage([fauxToolCall("finish", { summary: "not done", checks: [], unverified: ["pending"] })]);
		const { ai } = aiWith([task(), fauxAssistantMessage("report"), finish(), task(), finish()]);
		await runMission({
			mission: mission(root, ["exit 1"]),
			ai,
			sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			ledger: new Ledger({ path: ":memory:" }) as unknown as LedgerSink & never,
			isolation: "inplace",
			maxAttempts: 2,
			turnCap: 2,
			guardFinish: false,
			minEffortTurns: 0,
			subagents: { maxTotal: 1 },
			onEvent: (event) => events.push(event),
		});
		const children = events.filter((event) => event.type === "subagent");
		expect(children.map((event) => event.status)).toEqual(["spawned", "settled"]);
		const cards = events
			.filter((event) => event.type === "tool_call")
			.map((event) => event.card)
			.filter((card) => card.name === "subagent" && card.status !== "running");
		expect(cards.map((card) => card.status)).toEqual(["ok", "error"]);
		expect(cards[0].workerId).toBe(children[0].parentId);
		expect(cards[0].workerId).not.toBe(cards[1].workerId);
		expect(cards[1].head).toContain("limit");
		expect(
			events.filter((event) => event.type === "notice" && event.text.includes("worker stopped early: subagent")),
		).toHaveLength(0);
	});

	it("runs a subagent with its own report and refuses more than two at once", async () => {
		const { ai, faux } = aiWith([]);
		const root = repo({ "a.txt": "hello\n" });
		const { createSubagentTool } = await import("../src/index.ts");
		const context = {
			workspace: root,
			sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
			artifacts: new ArtifactStore({ kind: "memory" }),
		};
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		faux.setResponses([
			async () => {
				await gate;
				return fauxAssistantMessage("report one: a.txt says hello");
			},
			async () => {
				await gate;
				return fauxAssistantMessage("report two");
			},
		]);
		const tool = createSubagentTool({ ai, context });
		const first = tool.execute("1", { task: "read a.txt" });
		const second = tool.execute("2", { task: "other" });
		await new Promise((resolve) => setTimeout(resolve, 20));
		const third = await tool.execute("3", { task: "too many" });
		expect(third.isError).toBe(true);
		expect(JSON.stringify(third.content)).toContain("already running");
		release();
		expect(JSON.stringify((await first).content)).toContain("report one");
		expect((await second).isError).toBeUndefined();
	});
});

describe("missions without Git", () => {
	it("records the same file, hash and passing status for visible checks and the proof", async () => {
		const root = worktreeRoot();
		const before = "module.exports = (a, b) => a - b;\n";
		writeFileSync(join(root, "add.js"), before);
		writeFileSync(join(root, "check.js"), "require('node:assert').strictEqual(require('./add.js')(2, 2), 4);");
		const { ai } = aiWith([
			fauxAssistantMessage([
				fauxToolCall("write", {
					path: "add.js",
					content: `¶add.js#${contentTag(before)}\nmodule.exports = (a, b) => a + b;\n`,
				}),
			]),
			fauxAssistantMessage([fauxToolCall("checks", {})]),
			fauxAssistantMessage([fauxToolCall("finish", { summary: "fixed", checks: [], unverified: [] })]),
		]);
		const ledger = new Ledger({ path: ":memory:" });
		const task = mission(root, ["node check.js"]);
		try {
			const result = await runMission({
				mission: task,
				ai,
				sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true }),
				artifacts: new ArtifactStore({ kind: "memory" }),
				ledger,
				stateDir: join(root, ".bedrock"),
				maxAttempts: 1,
			});
			const checks = ledger
				.query({ missionId: task.id })
				.find((entry) => entry.kind === "evidence" && entry.command === "checks (visible gate)");
			expect(result.finalState).toBe("passed");
			expect(result.proof.gate?.treeHash).toMatch(/^nogit_[a-f0-9]{40}$/);
			expect(checks).toMatchObject({ exitCode: 0, treeHash: result.proof.gate?.treeHash });
			expect(result.proof.gate?.integrity.changedPaths).toEqual(["add.js"]);
			expect(result.proof.diffStat).toEqual({ files: 1, additions: 1, deletions: 1 });
		} finally {
			ledger.close();
		}
	});

	it("counts new, removed, empty and large files without counting runtime state or duplicated edits", async () => {
		const root = worktreeRoot();
		writeFileSync(join(root, "removed.txt"), "one\ntwo\n");
		writeFileSync(join(root, "empty.txt"), "");
		const { ai } = aiWith([
			() => {
				rmSync(join(root, "removed.txt"));
				writeFileSync(join(root, "empty.txt"), "new");
				writeFileSync(join(root, "added.txt"), "first version\n");
				writeFileSync(join(root, "added.txt"), "a\nb");
				writeFileSync(join(root, "large.txt"), "many lines\n".repeat(20000));
				return fauxAssistantMessage([fauxToolCall("finish", { summary: "updated", checks: [], unverified: [] })]);
			},
		]);
		const ledger = new Ledger({ path: ":memory:" });
		try {
			const result = await runMission({
				mission: mission(root, ["test -f added.txt"]),
				ai,
				sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true }),
				artifacts: new ArtifactStore({ kind: "memory" }),
				ledger,
				stateDir: join(root, ".bedrock"),
				maxAttempts: 1,
			});
			expect(result.finalState).toBe("passed");
			expect(result.proof.diffStat).toEqual({ files: 4, additions: 3, deletions: 2 });
			expect(result.proof.unverified.join(" ")).toContain("line counts omitted for 1 changed file");
			expect(result.proof.gate?.integrity.changedPaths).toEqual([
				"added.txt",
				"empty.txt",
				"large.txt",
				"removed.txt",
			]);
		} finally {
			ledger.close();
		}
	});

	it("counts an append and a large rewrite from line fingerprints in a non-Git project", async () => {
		const root = worktreeRoot();
		writeFileSync(join(root, "history.txt"), "first\n");
		writeFileSync(join(root, "report.txt"), `stable\n${"old\n".repeat(1100)}`);
		const { ai } = aiWith([
			() => {
				writeFileSync(join(root, "history.txt"), "first\nsecond\n");
				writeFileSync(join(root, "report.txt"), `stable\n${"new\n".repeat(1100)}`);
				return fauxAssistantMessage([fauxToolCall("finish", { summary: "updated", checks: [], unverified: [] })]);
			},
		]);
		const ledger = new Ledger({ path: ":memory:" });
		try {
			const result = await runMission({
				mission: mission(root, ["test -f history.txt"]),
				ai,
				sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true }),
				artifacts: new ArtifactStore({ kind: "memory" }),
				ledger,
				stateDir: join(root, ".bedrock"),
				maxAttempts: 1,
			});
			expect(result.finalState).toBe("passed");
			expect(result.proof.diffStat).toEqual({ files: 2, additions: 1101, deletions: 1100 });
		} finally {
			ledger.close();
		}
	});
});

describe("interrupted worktree recovery", () => {
	it.each(["cancel", "provider failure", "ignored output", "untouched"])(
		"keeps only unfinished local changes after %s",
		async (scenario) => {
			const root = repo({ "README.md": "original\n", ".gitignore": "draft.pdf\n" });
			const controller = new MissionController();
			const path = scenario === "ignored output" ? "draft.pdf" : "PROGRESS.md";
			const { ai } = aiWith([
				...(scenario === "untouched"
					? []
					: [fauxAssistantMessage([fauxToolCall("write", { path, content: "partial\n" })])]),
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 unauthorized" }),
			]);
			const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
			const initialHead = git("rev-parse", "HEAD");
			const initialBranch = git("branch", "--show-current");
			const notices: string[] = [];
			let checkout = "";
			const ledger = new Ledger({ path: ":memory:" });
			try {
				const result = await runMission({
					mission: mission(root),
					ai,
					controller,
					sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true }),
					artifacts: new ArtifactStore({ kind: "memory" }),
					ledger,
					worktreeRoot: worktreeRoot(),
					pinnedModel: true,
					onEvent(event) {
						if (event.type === "worker_spawned") checkout = event.spec.workspace;
						if (event.type === "notice") notices.push(event.text);
						if (scenario === "cancel" && event.type === "tool_call" && event.card.status === "ok")
							controller.cancel();
					},
				});
				expect(checkout).not.toBe("");
				expect(checkout).not.toBe(root);
				expect(git("rev-parse", "HEAD")).toBe(initialHead);
				expect(git("branch", "--show-current")).toBe(initialBranch);
				expect(git("status", "--porcelain", "--ignored")).toBe("");
				expect(result.proof.review).toBeUndefined();
				expect(result.proof.delivery).toBeUndefined();
				if (scenario === "untouched") {
					expect(result.proof.checkpoints).toEqual([]);
					expect(git("worktree", "list")).not.toContain(checkout);
					return;
				}
				if (scenario === "cancel") expect(result.finalState).toBe("cancelled");
				expect(result.proof.checkpoints).toHaveLength(1);
				expect(result.proof.checkpoints[0].label).toContain(checkout);
				expect(notices.join("\n")).toContain(checkout);
				expect(readFileSync(join(checkout, path), "utf8")).toBe("partial\n");
			} finally {
				ledger.close();
			}
		},
	);
});
