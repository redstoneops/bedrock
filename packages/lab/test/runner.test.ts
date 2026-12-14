import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ai } from "@bedrock/ai";
import { defaultConfig } from "@bedrock/protocol";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	computeMetrics,
	createMissionRunner,
	listPendingRuns,
	listRuns,
	loadSuite,
	loadTerminalBenchTasks,
	runHoldout,
	runSuite,
	taskDigest,
} from "../src/index.ts";

const suitePath = join(import.meta.dirname, "..", "..", "..", "evals", "bedrock-hard", "suite.json");
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scriptedAi(lineFour: string): () => Ai {
	return () => {
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("edit", { patch: `¶range.js\nPUT 4\n${lineFour}` })]),
			fauxAssistantMessage([
				fauxToolCall("finish", { summary: "fixed range", checks: ["npm test"], unverified: [] }),
			]),
		]);
		return new Ai({ config: defaultConfig(), models });
	};
}

describe("mission runner with an independent holdout", () => {
	const suite = loadSuite(suitePath);
	const rangeOnly = { ...suite, tasks: suite.tasks.filter((task) => task.id === "range-off-by-one") };
	const config = defaultConfig();
	config.loop.maxParallelWorkers = 1;

	it("loads the bundled suite with absolute fixture paths", () => {
		expect(suite.tasks.length).toBeGreaterThanOrEqual(3);
		expect(suite.tasks.every((task) => task.fixture?.startsWith("/"))).toBe(true);
	});

	it("distinguishes changed task inputs without recording the fixture path", () => {
		const task = rangeOnly.tasks[0];
		const held = Buffer.from("private grader");
		const digest = taskDigest(task, "tree", held);
		expect(digest).toMatch(/^[a-f0-9]{64}$/);
		expect(taskDigest({ ...task, fixture: "a different path" }, "tree", held)).toBe(digest);
		expect(taskDigest(task, "other", held)).not.toBe(digest);
		expect(taskDigest(task, "tree", Buffer.from("changed grader"))).not.toBe(digest);
		expect(taskDigest({ ...task, goal: "changed" }, "tree", held)).not.toBe(digest);
		expect(taskDigest({ ...task, gate: ["true"] }, "tree", held)).not.toBe(digest);
		expect(taskDigest({ ...task, holdout: ["true"] }, "tree", held)).not.toBe(digest);
	});

	it("withholds the evaluator file from setup, the worktree and its Git history", async () => {
		const task = rangeOnly.tasks[0];
		const runner = createMissionRunner({
			makeAi: scriptedAi("\tfor (let i = start; i < end; i++) out.push(i);"),
			maxAttempts: 1,
		});
		const attempt = await runner(
			{
				...task,
				setup: "test ! -e holdout.js",
				gate: [...task.gate, 'test ! -e holdout.js && test -z "$(git log --all --oneline -- holdout.js)"'],
			},
			config,
			1,
		);
		expect(attempt).toMatchObject({ finalState: "passed", holdoutPassed: true });
	});

	it("rejects a conflicting evaluator file even if the visible checks pass", async () => {
		const runner = createMissionRunner({
			makeAi: scriptedAi("\tfor (let i = start; i < end; i++) out.push(i);"),
			maxAttempts: 1,
		});
		const attempt = await runner({ ...rangeOnly.tasks[0], setup: "touch holdout.js" }, config, 1);
		expect(attempt).toMatchObject({ finalState: "passed", holdoutPassed: false });
	});

	it("requires at least one nonblank evaluator command", () => {
		expect(runHoldout(tmpdir(), [])).toBe(false);
		expect(runHoldout(tmpdir(), ["   "])).toBe(false);
	});

	it("fails the holdout when a formatter hides a failing check in a pipeline", () => {
		expect(runHoldout(tmpdir(), ["printf '42' | cat"])).toBe(true);
		expect(runHoldout(tmpdir(), ["printf '42' | (cat && exit 7) | cat"])).toBe(false);
	});

	it("refuses a changed setup tree before creating a second worker", async () => {
		const root = mkdtempSync(join(tmpdir(), "bedrock-lab-repeat-"));
		dirs.push(root);
		const source = join(root, "input.txt");
		writeFileSync(source, "initial");
		const checkpoint = { runnerId: "scripted-v1", runsDir: join(root, "runs") };
		const makeAi = scriptedAi("\tfor (let i = start; i < end; i++) out.push(i);");
		let workers = 0;
		const options = {
			suite: { ...rangeOnly, tasks: [{ ...rangeOnly.tasks[0], setup: `cp '${source}' expected.txt` }] },
			config,
			attempts: 2,
			runner: createMissionRunner({
				maxAttempts: 1,
				makeAi: () => {
					workers++;
					return makeAi();
				},
			}),
		};
		const stop = new AbortController();
		await expect(
			runSuite({ ...options, checkpoint: { ...checkpoint, signal: stop.signal }, onAttempt: () => stop.abort() }),
		).rejects.toMatchObject({ progress: { reusable: 1 } });
		writeFileSync(source, "other");
		const resume = () => runSuite({ ...options, checkpoint: { ...checkpoint, resume: true } });
		await expect(resume()).rejects.toThrow("initial task inputs changed");
		expect(workers).toBe(1);
		expect(listRuns(checkpoint.runsDir)).toEqual([]);
		expect(listPendingRuns(checkpoint.runsDir)[0].reusable).toBe(1);
		writeFileSync(source, "initial");
		const completed = await resume();
		expect(workers).toBe(2);
		expect(completed.attempts[0].inputs?.taskDigest).toBe(completed.attempts[1].inputs?.taskDigest);
	});
	it("stops a failed setup pipeline before creating the worker", async () => {
		let created = false;
		const runner = createMissionRunner({
			makeAi: () => {
				created = true;
				throw new Error("worker started");
			},
		});
		await expect(runner({ ...rangeOnly.tasks[0], setup: "(exit 7) | cat" }, config, 1)).rejects.toMatchObject({
			status: 7,
		});
		expect(created).toBe(false);
	});

	it.each([
		[0.1, 2, 0.1],
		[3, 0.4, 0.4],
		[undefined, 1, 1],
		[0, 9, 0],
	])("keeps the smaller of the configured %s and task %s dollar limits", async (cap, maxUsd, expected) => {
		const settings = defaultConfig();
		settings.budget.usd = cap;
		const runner = createMissionRunner({
			makeAi: (config) => {
				expect(config.budget.usd).toBe(expected);
				throw new Error("checked before a model request");
			},
		});
		await expect(runner({ id: "cap", goal: "add test", gate: ["true"], maxUsd }, settings, 1)).rejects.toThrow(
			"checked before",
		);
		expect(settings.budget.usd).toBe(cap);
	});

	it("keeps a pinned benchmark worker on its provider after a rejection", async () => {
		const selected = fauxProvider({ provider: "fixed", models: [{ id: "flash" }] });
		const alternate = fauxProvider({ provider: "other", models: [{ id: "pro" }] });
		const models = createModels();
		models.setProvider(selected.provider);
		models.setProvider(alternate.provider);
		selected.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "model_not_found: flash" }),
		]);
		alternate.setResponses([fauxAssistantMessage("unrequested fallback")]);
		const settings = defaultConfig();
		settings.roles.default = "fixed/flash";
		settings.roles.roles.worker = { model: "fixed/flash", fallback: ["other/pro"] };
		settings.loop.maxParallelWorkers = 1;
		const runner = createMissionRunner({
			makeAi: (config) => new Ai({ config, models }),
			maxAttempts: 1,
			features: { pinnedModel: true },
		});
		const attempt = await runner(
			{ id: "pinned", goal: "write the result", gate: ["test -e answer.txt"] },
			settings,
			1,
		);
		expect(attempt.finalState).not.toBe("passed");
		expect(selected.state.callCount).toBe(1);
		expect(alternate.state.callCount).toBe(0);
	});

	it("scores a general fix as solved", async () => {
		const run = await runSuite({
			suite: rangeOnly,
			config,
			runner: createMissionRunner({
				makeAi: scriptedAi("\tfor (let i = start; i < end; i++) out.push(i);"),
				maxAttempts: 1,
			}),
		});
		expect(run.attempts[0]).toMatchObject({ taskId: "range-off-by-one", finalState: "passed", holdoutPassed: true });
		expect(run.metrics.falseCompletionRate).toBe(0);
	});

	it("does not rebrand an automatically detected gate command as a holdout", async () => {
		const runner = createMissionRunner({
			makeAi: scriptedAi("\tfor (let i = start; i < end; i++) out.push(i);"),
			maxAttempts: 1,
		});
		const result = await runner({ ...rangeOnly.tasks[0], gate: [], holdout: ["npm test"] }, config, 1);
		expect(result).toMatchObject({
			finalState: "passed",
			holdoutPassed: false,
			evaluation: { kind: "visible-replay", passed: true },
		});
	});

	it("counts a special-cased fix as a false completion", async () => {
		const gamed = "\tif (start === 0 && end === 3) return [0, 1, 2]; for (let i = start; i <= end; i++) out.push(i);";
		const run = await runSuite({
			suite: rangeOnly,
			config,
			runner: createMissionRunner({ makeAi: scriptedAi(gamed), maxAttempts: 1 }),
		});
		expect(run.attempts[0]).toMatchObject({ finalState: "passed", holdoutPassed: false });
		expect(computeMetrics(run.attempts).falseCompletionRate).toBe(1);
		expect(run.metrics.bestAtK).toBe(0);
	});
});

describe("Terminal-Bench adapter", () => {
	it("maps task.yaml to a task whose success is entirely holdout", () => {
		const root = mkdtempSync(join(tmpdir(), "bedrock-tb-"));
		dirs.push(root);
		mkdirSync(join(root, "fix-nginx"));
		writeFileSync(
			join(root, "fix-nginx", "task.yaml"),
			"instruction: |\n  Make nginx serve /app on port 8080.\ndifficulty: medium\ncategory: system-administration\ntags: [nginx]\n",
		);
		writeFileSync(join(root, "fix-nginx", "run-tests.sh"), "pytest\n");
		mkdirSync(join(root, "not-a-task"));
		const tasks = loadTerminalBenchTasks(root);
		expect(tasks).toHaveLength(1);
		expect(tasks[0]).toMatchObject({
			id: "fix-nginx",
			goal: "Make nginx serve /app on port 8080.",
			gate: ["true"],
			tags: ["medium", "system-administration", "nginx"],
		});
		expect(tasks[0].holdout?.[0]).toContain("run-tests.sh");
		expect(loadTerminalBenchTasks(root, { tags: ["security"] })).toHaveLength(0);
	});
});
