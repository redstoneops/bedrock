import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "@bedrock/protocol";
import { describe, expect, it, onTestFinished } from "vitest";
import { loadRunById, type ReplayPlan, type RunRecord, replayEvolution, runSuite, saveRun } from "../src/index.ts";

async function record(id: string, held: boolean, candidate: boolean) {
	const taskId = held ? "b" : "a";
	const config = defaultConfig();
	config.loop.workerTurnCap = candidate ? 4 : 1;
	const run = await runSuite({
		suite: {
			name: "demo",
			description: "trial",
			tasks: [{ id: taskId, goal: taskId, gate: ["true"], holdout: ["echo checked"] }],
			holdoutTasks: ["b"].filter((id) => id === taskId),
		},
		config,
		runner: async () => ({
			taskId,
			finalState: candidate ? "passed" : "failed",
			holdoutPassed: candidate,
			evaluation: { kind: "holdout", passed: candidate },
			inputs: {
				taskDigest: taskId.repeat(64),
				workerModels: ["one/script"],
				turnCap: config.loop.workerTurnCap,
				parallel: 1,
				maxAttempts: 1,
				maxUsd: held ? 1 : 2,
				modelPlanning: false,
				pinnedModel: true,
			},
			tokens: 7,
			costUsd: 0.002,
			wallClockMs: 2,
			turns: 1,
		}),
	});
	return { ...run, runId: id };
}

async function fixture(edit?: (a: RunRecord) => void) {
	const root = mkdtempSync(join(tmpdir(), "bedrock-lab-replay-"));
	const dir = join(root, ".bedrock", "lab", "runs");
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const plan: ReplayPlan = {
		base: { id: "base", search: "run_a", promotion: "run_b" },
		rounds: [
			[{ id: "next", search: "run_c", promotion: "run_d" }],
			[{ id: "spare", search: "run_e", promotion: "run_not_read" }],
		],
		holdoutThreshold: 1,
	};
	for (const run of [
		await record("run_a", false, false),
		await record("run_b", true, false),
		await record("run_c", false, true),
		await record("run_d", true, true),
		await record("run_e", false, false),
	]) {
		if (run.runId === "run_d") edit?.(run);
		saveRun(dir, run);
	}
	return { root, dir, plan };
}

describe("offline replay", () => {
	it("recomputes promotion from attempts and never opens an unselected holdout", async () => {
		const { dir, plan } = await fixture((run) => {
			run.metrics.bestAtK = 0;
		});
		const files = readdirSync(dir);
		const result = await replayEvolution(plan, dir);
		expect(result.promoted?.variant.id).toBe("next");
		expect(result.archive.map((e) => e.holdout?.runId)).toEqual(["run_b", "run_d", undefined]);
		expect(result.log[0]).toContain("Offline replay");
		expect(await replayEvolution(plan, dir)).toEqual(result);
		expect(readdirSync(dir)).toEqual(files);
		expect(loadRunById(dir, "run_d").metrics.bestAtK).toBe(1);
		expect(JSON.parse(readFileSync(join(dir, "run_d", "run.json"), "utf8")).metrics.bestAtK).toBe(0);
	});

	it("rejects a claimed solve on a failed reserved task", async () => {
		const { dir, plan } = await fixture((run) => {
			run.attempts[0].holdoutPassed = false;
			run.attempts[0].evaluation!.passed = false;
		});
		const result = await replayEvolution(plan, dir);
		expect(result.promoted).toBeUndefined();
		expect(result.archive[1].holdout).toMatchObject({ success: 0, falseCompletionRate: 1 });
	});

	const changes: [string, (run: RunRecord) => void][] = [
		[
			"reserved tasks",
			(run) => {
				run.plan!.reserved = [];
			},
		],
		[
			"reserved tasks",
			(run) => {
				run.plan!.tasks = ["a"];
				run.plan!.reserved = ["a"];
				run.attempts[0].taskId = "a";
			},
		],
		[
			"settings between",
			(run) => {
				run.config.loop.workerTurnCap = 5;
			},
		],
		[
			"settings between",
			(run) => {
				run.attempts[0].inputs!.turnCap = 5;
			},
		],
		[
			"settings between",
			(run) => {
				run.variant = "other";
			},
		],
		[
			"settings between",
			(run) => {
				run.plan!.runtime = "other";
			},
		],
		[
			"worker settings",
			(run) => {
				run.attempts[0].inputs!.workerModels.push("two/other");
			},
		],
		[
			"different task inputs",
			(run) => {
				run.attempts[0].inputs!.taskDigest = "f".repeat(64);
			},
		],
		[
			"runner error",
			(run) => {
				run.attempts[0].error = "aborted";
			},
		],
		[
			"run plan",
			(run) => {
				delete run.plan;
			},
		],
		[
			"independent verdict",
			(run) => {
				run.attempts[0].evaluation = { kind: "visible-replay", passed: true };
			},
		],
	];
	it.each(changes)("rejects inconsistent evidence (%s)", async (message, change) => {
		const { dir, plan } = await fixture(change);
		await expect(replayEvolution(plan, dir)).rejects.toThrow(message);
	});

	it("rejects missing runs, ambiguous IDs and invalid plans", async () => {
		const { dir, plan } = await fixture();
		const missing = { ...plan, rounds: [[{ id: "next", search: "run_c" }]] };
		await expect(replayEvolution(missing, dir)).rejects.toThrow("missing promotion run for next");
		await expect(replayEvolution({ ...plan, rounds: [] }, dir)).rejects.toThrow("replay round");
		await expect(replayEvolution({ ...plan, rounds: [[plan.base]] }, dir)).rejects.toThrow("distinct ID");
		await expect(replayEvolution({ ...plan, rounds: [[{ id: "x", search: "run_a" }]] }, dir)).rejects.toThrow(
			"reused run",
		);
		await expect(replayEvolution({ ...plan, holdoutThreshold: 2 }, dir)).rejects.toThrow("holdoutThreshold");
		expect(() => loadRunById(dir, "../run_e")).toThrow("run ID");
		expect(() => loadRunById(dir, "run_not_read")).toThrow("cannot find run");
	});
});

describe("lab replay command", () => {
	it.each([0, 1, 2])("returns exit status %d for a recommendation, rejection or invalid input", async (status) => {
		const { root, plan } = await fixture((run) => {
			if (status === 1) {
				run.attempts[0].holdoutPassed = false;
				run.attempts[0].evaluation!.passed = false;
			}
			if (status === 2) run.plan!.reserved = [];
		});
		writeFileSync(join(root, "plan.json"), JSON.stringify(plan));
		const result = spawnSync(
			process.execPath,
			[
				"--conditions=bedrock-source",
				join(import.meta.dirname, "../../cli/src/main.ts"),
				"lab",
				"replay",
				"plan.json",
			],
			{
				cwd: root,
				encoding: "utf8",
				env: { ...process.env, HOME: root, BEDROCK_HOME: join(root, "home"), BEDROCK_SCRIPT: undefined },
			},
		);
		expect(result.status, result.stderr).toBe(status);
		if (status === 2) expect(result.stderr).toContain("only reserved tasks");
		else {
			expect(result.stdout).toContain("promotion run_d");
			expect(result.stdout).toContain(status === 0 ? "promoted next for review" : "nothing promoted");
			if (status === 1) expect(result.stdout).toContain("false completion 100.0%");
		}
	});
});
