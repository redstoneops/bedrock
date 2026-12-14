import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { type BenchTask, listRuns } from "../src/index.ts";

const cli = join(import.meta.dirname, "../../cli/src/main.ts");
function lab(task: Partial<BenchTask>, ...flags: string[]) {
	const root = mkdtempSync(join(tmpdir(), "bedrock-lab-cli-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "project");
	mkdirSync(cwd);
	const script = join(root, "script.json");
	const steps = [
		{ tools: [{ name: "ls", args: { path: "." } }] },
		{ tools: [{ name: "write", args: { path: "sum.txt", content: "42\n" } }] },
		{ tools: [{ name: "finish", args: { summary: "Stored the sum", checks: [], unverified: [] } }] },
	];
	writeFileSync(script, JSON.stringify(steps));
	const job = {
		id: "add",
		goal: "Store the sum of 20 and 22 in sum.txt",
		gate: ["test -f sum.txt"],
		holdout: ["grep -qx 42 sum.txt"],
		...task,
	};
	writeFileSync(join(cwd, "tasks.json"), JSON.stringify({ name: "demo", description: "Add", tasks: [job] }));
	const result = spawnSync(
		process.execPath,
		[
			"--conditions=bedrock-source",
			cli,
			"lab",
			"run",
			"tasks.json",
			"--max-attempts",
			"1",
			"--parallel",
			"1",
			"--no-web",
			...flags,
		],
		{
			cwd,
			encoding: "utf8",
			env: { ...process.env, HOME: root, BEDROCK_HOME: join(root, ".bedrock"), BEDROCK_SCRIPT: script },
		},
	);
	expect(result.error).toBeUndefined();
	const runs = listRuns(join(cwd, ".bedrock/lab/runs"));
	expect(runs, result.stderr).toHaveLength(1);
	return { ...result, run: runs[0] };
}

describe("lab command", () => {
	it.each([
		["--max-attempts", "0"],
		["--max-attempts", "0.5"],
		["--parallel", "0"],
		["--parallel", "0.5"],
		["--turns", "0"],
		["--attempts", "0"],
	])("rejects %s %s before setup or reserving a run", (flag, value) => {
		const root = mkdtempSync(join(tmpdir(), "bedrock-lab-limits-"));
		onTestFinished(() => rmSync(root, { recursive: true, force: true }));
		const cwd = join(root, "project");
		mkdirSync(cwd);
		const marker = join(root, "setup");
		const script = join(root, "script.json");
		writeFileSync(script, JSON.stringify([{ text: "unexpected worker" }]));
		const task = { id: "a", goal: "work", gate: ["true"], holdout: ["echo ok"], setup: `touch '${marker}'` };
		writeFileSync(join(cwd, "suite.json"), JSON.stringify({ name: "invalid", description: "", tasks: [task] }));
		const result = spawnSync(
			process.execPath,
			["--conditions=bedrock-source", cli, "lab", "run", "suite.json", flag, value],
			{
				cwd,
				encoding: "utf8",
				env: { ...process.env, HOME: root, BEDROCK_HOME: join(root, "home"), BEDROCK_SCRIPT: script },
			},
		);
		expect(result.status, result.stderr).toBe(2);
		expect(result.stderr).toContain(`${flag} expects a positive integer`);
		expect(existsSync(marker)).toBe(false);
		expect(existsSync(join(cwd, ".bedrock", "lab", "runs"))).toBe(false);
	});
	it("stops at the requested turn cap and records the effective model and features", () => {
		const { run, status } = lab({}, "--turns", "1");
		expect(status).toBe(1);
		expect(run.attempts[0].turns).toBe(1);
		expect(run.metrics.solved).toBe(0);
		expect(run.config.loop.workerTurnCap).toBe(1);
		expect(run.config.web).toBe("off");
		expect(run.config.roles.default).toBe("script/scripted");
		expect(run.config.loop.advisor).toBe(false);
		expect(run.config.loop.redTeam).toBe(false);
	});
	it("records failed setup as a runner error with a distinct exit status", () => {
		const { run, status, stdout } = lab({ setup: "false" });
		expect(status).toBe(2);
		expect(run.metrics.tasks).toBe(1);
		expect(run.attempts[0].error).toContain("Command failed");
		expect(stdout).toContain("runner errors: 1");
	});

	it.each([{ holdout: undefined }, { holdout: ["  test -f sum.txt "] }])(
		"labels a visible replay for %o",
		({ holdout }) => {
			const { run, status, stdout } = lab({ holdout });
			expect(status).toBe(1);
			expect(run.attempts[0]).toMatchObject({
				finalState: "passed",
				holdoutPassed: false,
				evaluation: { kind: "visible-replay", passed: true },
			});
			expect(run.metrics).toMatchObject({ solved: 0, passAt1: 0, bestAtK: 0, falseCompletionRate: 0 });
			expect(stdout).toContain("visible replay pass");
			expect(stdout).not.toContain("holdout pass");
		},
	);

	it("distinguishes false completion from absent evidence", () => {
		const { run, status, stdout } = lab({ holdout: ["grep -qx 41 sum.txt"] });
		expect(status).toBe(1);
		expect(run.metrics).toMatchObject({ solved: 0, falseCompletionRate: 1 });
		expect(stdout).toContain("holdout FAIL");
	});

	it("starts each repeated attempt with a fresh scripted provider", () => {
		const { run, status, stderr } = lab({}, "--turns", "5", "--attempts", "2");
		expect(status, stderr).toBe(0);
		expect(run.attempts.map((a) => a.holdoutPassed)).toEqual([true, true]);
		expect(run.plan).toMatchObject({ tasks: ["add"], reserved: [], attemptsPerTask: 2 });
		expect(run.attempts[0].inputs).toMatchObject({
			taskDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
			workerModels: ["script/scripted"],
			maxAttempts: 1,
			parallel: 1,
			turnCap: 5,
			modelPlanning: false,
		});
		expect(run.attempts[0].inputs).toEqual(run.attempts[1].inputs);
		expect(run.attempts.map((a) => a.attempt)).toEqual([1, 2]);
		expect(stderr).not.toContain("No more faux responses");
	});
});
