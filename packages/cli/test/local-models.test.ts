import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

it("lists a local catalog and runs a full lab mission with a local model and independent holdout", () => {
	const home = mkdtempSync(join(tmpdir(), "bedrock-local-cli-"));
	try {
		const cwd = join(home, "workspace");
		mkdirSync(cwd);
		const mock = pathToFileURL(join(import.meta.dirname, "local-provider-mock.ts")).href;
		const source = join(import.meta.dirname, "..", "src", "main.ts");
		const run = (...args: string[]) =>
			spawnSync(
				process.execPath,
				["--conditions=bedrock-source", "--disable-warning=ExperimentalWarning", "--import", mock, source, ...args],
				{ encoding: "utf8", cwd, timeout: 20000, env: { HOME: home, PATH: process.env.PATH } },
			);
		const listed = run("models", "ollama");
		expect(listed.status, listed.stderr).toBe(0);
		expect(listed.stdout).toMatch(/ollama\/coder:7b .* local/);
		const task = {
			id: "answer",
			goal: "Write 42 in answer.txt",
			gate: ["test -f answer.txt"],
			holdout: ["grep -qx 42 answer.txt"],
		};
		writeFileSync(join(cwd, "suite.json"), JSON.stringify({ name: "local", tasks: [task] }));
		const mission = run(
			"lab",
			"run",
			"suite.json",
			"--model",
			"ollama/coder:7b",
			"--no-advisor",
			"--no-red-team",
			"--max-attempts",
			"1",
			"--turns",
			"4",
		);
		expect(mission.status, mission.stderr).toBe(0);
		expect(mission.stdout, mission.stderr).toContain("1/1 solved");
	} finally {
		rmSync(home, { force: true, recursive: true });
	}
});

it("starts a real local-provider request with tools even when the model supplies no JSON plan", () => {
	const home = mkdtempSync(join(tmpdir(), "bedrock-direct-cli-"));
	try {
		const cwd = join(home, "empty");
		mkdirSync(cwd);
		const mock = pathToFileURL(join(import.meta.dirname, "local-provider-mock.ts")).href;
		const source = join(import.meta.dirname, "..", "src", "main.ts");
		const result = spawnSync(
			process.execPath,
			[
				"--conditions=bedrock-source",
				"--disable-warning=ExperimentalWarning",
				"--import",
				mock,
				source,
				"Investigue o problema.\nSalve o resultado em answer.txt.",
				"--model",
				"ollama/coder:7b",
				"--no-tui",
			],
			{
				cwd,
				encoding: "utf8",
				timeout: 20_000,
				env: { HOME: home, PATH: process.env.PATH, BEDROCK_TEST_TRACE: "1" },
			},
		);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stderr.match(/(?:worker|auxiliary) call/g)).toEqual(["worker call", "worker call"]);
		expect(result.stdout).toContain("== FOR REVIEW ==");
		expect(result.stdout).not.toMatch(/no JSON|--gate|\[(gate|plan|verify)\]|not a git repository|0\/0|UNVERIFIED/i);
		expect(readFileSync(join(cwd, "answer.txt"), "utf8")).toBe("42\n");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
