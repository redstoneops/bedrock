import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "@bedrock/protocol";
import { describe, expect, it, onTestFinished } from "vitest";
import { listRuns, loadRun, reportRun, runSuite, saveRun } from "../src/index.ts";

async function record() {
	const root = mkdtempSync(join(tmpdir(), "bedrock-lab-store-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const run = await runSuite({
		suite: {
			name: "disk",
			description: "read",
			tasks: [{ id: "one", goal: "one", gate: ["true"], holdout: ["echo check"] }],
		},
		config: defaultConfig(),
		attempts: 2,
		runner: async (task) => ({
			taskId: task.id,
			finalState: "failed",
			holdoutPassed: false,
			evaluation: { kind: "holdout", passed: false },
			tokens: 12,
			costUsd: 0.003,
			wallClockMs: 10,
			turns: 1,
		}),
	});
	const runs = join(root, ".bedrock", "lab", "runs");
	const dir = saveRun(runs, run);
	return { root, runs, dir, run, path: join(dir, "run.json"), trace: join(dir, "attempts.jsonl") };
}

describe("reading stored lab evidence", () => {
	it("derives reports from the recorded attempts and preserves the original files", async () => {
		const { dir, run, path } = await record();
		run.metrics.solved = 77;
		run.metrics.bestAtK = 1;
		writeFileSync(path, JSON.stringify(run));
		expect(reportRun(run)).toContain("0/1 solved");
		expect(loadRun(dir)?.metrics).toMatchObject({ solved: 0, bestAtK: 0, tokens: 24, costPerSolved: undefined });
		expect(JSON.parse(readFileSync(path, "utf8")).metrics.solved).toBe(77);
	});
	it("accepts JSON Lines with CRLF or no final newline and reordered object fields", async () => {
		const { dir, run, trace } = await record();
		const rows = run.attempts.map((a) => JSON.stringify(Object.fromEntries(Object.entries(a).reverse())));
		for (const ending of ["", "\r\n"]) {
			writeFileSync(trace, rows.join("\r\n") + ending);
			expect(loadRun(dir)?.attempts).toEqual(run.attempts);
		}
	});
	it("rejects a verdict that disagrees with the saved attempt log", async () => {
		const { dir, run, path } = await record();
		run.attempts[1].finalState = "passed";
		run.attempts[1].holdoutPassed = true;
		run.attempts[1].evaluation!.passed = true;
		writeFileSync(path, JSON.stringify(run));
		expect(() => loadRun(dir)).toThrow("disagrees with attempts.jsonl at line 2");
	});
	it("rejects invalid denominators even when both copies lost the same attempt", async () => {
		const { dir, run, path, trace } = await record();
		run.attempts.pop();
		writeFileSync(path, JSON.stringify(run));
		expect(() => loadRun(dir)).toThrow("mismatched attempt counts");
		writeFileSync(trace, JSON.stringify(run.attempts[0]));
		expect(() => loadRun(dir)).toThrow("1 attempts, expected 2");
	});
	it("distinguishes an unpublished directory from a missing trial log", async () => {
		const { dir, path, trace } = await record();
		rmSync(trace);
		expect(() => loadRun(dir)).toThrow("missing attempts.jsonl");
		rmSync(path);
		expect(loadRun(dir)).toBeUndefined();
	});
	it("rejects a mismatched run identity", async () => {
		const { dir, run, path } = await record();
		writeFileSync(path, JSON.stringify({ ...run, runId: "another" }));
		expect(() => loadRun(dir)).toThrow("invalid run metadata");
	});
});

it("lists readable neighbors of malformed records and reports each skipped ID", async () => {
	const { root, runs, run } = await record();
	for (const id of ["run_bad", "run_cut", "run_pending"]) {
		mkdirSync(join(runs, id));
	}
	writeFileSync(join(runs, "run_bad", "run.json"), "{");
	writeFileSync(join(runs, "run_cut", "run.json"), JSON.stringify({ ...run, runId: "run_cut" }));
	expect(() => listRuns(runs)).toThrow();
	const invalid: string[] = [];
	expect(listRuns(runs, (id) => invalid.push(id)).map((r) => r.runId)).toEqual([run.runId]);
	expect(invalid.sort()).toEqual(["run_bad", "run_cut"]);
	const result = spawnSync(
		process.execPath,
		["--conditions=bedrock-source", join(import.meta.dirname, "../../cli/src/main.ts"), "lab", "runs"],
		{
			cwd: root,
			encoding: "utf8",
			env: { ...process.env, HOME: root, BEDROCK_HOME: join(root, "home"), BEDROCK_SCRIPT: undefined },
		},
	);
	expect(result.status, result.stderr).toBe(2);
	expect(result.stdout).toContain(run.runId);
	expect(result.stdout).toContain("0/1 solved");
	expect(result.stderr).toContain("skipped lab run run_bad");
	expect(result.stderr).toContain("skipped lab run run_cut");
	expect(result.stderr).not.toContain("run_pending");
});
