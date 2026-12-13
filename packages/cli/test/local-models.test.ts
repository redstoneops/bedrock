import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
