import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { listPendingRuns, listRuns } from "../src/index.ts";

it.skipIf(process.platform === "win32")("recovers after SIGKILL without replaying a completed holdout", async () => {
	const root = mkdtempSync(join(tmpdir(), "bedrock-lab-crash-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "project");
	mkdirSync(cwd);
	const runs = join(cwd, ".bedrock/lab/runs");
	const script = join(root, "script.json");
	const counter = join(root, "calls");
	const ready = join(root, "continue");
	const steps = [
		{ tools: [{ name: "write", args: { path: "value.txt", content: "42\n" } }] },
		{ tools: [{ name: "finish", args: { summary: "written", checks: [], unverified: [] } }] },
	];
	writeFileSync(script, JSON.stringify(steps));
	const tasks = ["first", "second"].map((id) => ({
		id,
		goal: "Store 6 x 7 in value.txt",
		// Leave the process in setup until the parent receives the first verdict.
		setup: id === "second" ? `test -f '${ready}' || { sleep 3; exit 1; }` : undefined,
		gate: ["test -f value.txt"],
		holdout: [`grep -qx 42 value.txt && echo ${id} >> '${counter}'`],
	}));
	writeFileSync(join(cwd, "suite.json"), JSON.stringify({ name: "resume", description: "", tasks }));
	const env = { ...process.env, HOME: root, TMPDIR: root, BEDROCK_HOME: join(root, "home"), BEDROCK_SCRIPT: script };
	const base = ["--conditions=bedrock-source", join(import.meta.dirname, "../../cli/src/main.ts"), "lab"];
	const flags = ["suite.json", "--max-attempts", "1", "--parallel", "1", "--no-web", "--turns", "4"];
	const lab = (...args: string[]) =>
		spawnSync(process.execPath, [...base, ...args], { cwd, env, encoding: "utf8", timeout: 15_000 });
	const child = spawn(process.execPath, [...base, "run", ...flags], {
		cwd,
		env,
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "",
		stderr = "",
		interrupted = false;
	const kill = () => {
		if (child.pid && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
	};
	child.stdout.on("data", (chunk) => {
		stdout += chunk;
		if (!interrupted && /^first\s+passed\s+holdout pass/m.test(stdout)) {
			interrupted = true;
			kill();
		}
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	const deadline = setTimeout(kill, 15_000);
	const signal = await new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (_, signal) => resolve(signal));
	}).finally(() => clearTimeout(deadline));
	expect(interrupted, stderr).toBe(true);
	expect(signal).toBe("SIGKILL");
	expect(listRuns(runs)).toEqual([]);
	const [pending] = listPendingRuns(runs);
	expect(pending).toMatchObject({ reusable: 1, total: 2 });
	expect(stderr).toContain(`checkpoint ${pending.runId}`);
	const history = lab("runs");
	expect(history.status, history.stderr).toBe(0);
	expect(history.stdout).toContain(`partial  ${pending.runId}`);
	expect(history.stdout).toContain("1/2 reusable  no score");
	expect(history.stdout).not.toContain("solved");
	writeFileSync(ready, "ready");
	const wrong = lab("resume", pending.runId, ...flags.slice(0, -1), "8");
	expect(wrong.status, wrong.stderr).toBe(2);
	expect(wrong.stderr).toContain("incompatible");
	writeFileSync(script, JSON.stringify([...steps, { text: "different" }]));
	const changed = lab("run", ...flags, "--resume");
	expect(changed.status, changed.stderr).toBe(2);
	expect(changed.stderr).toContain("no compatible");
	expect(readFileSync(counter, "utf8")).toBe("first\n");
	writeFileSync(script, JSON.stringify(steps));
	const result = lab("run", ...flags, "--resume");
	expect(result.status, result.stderr).toBe(0);
	expect(result.stderr).toContain(`resumed ${pending.runId} · 1/2 attempts reused`);
	expect(result.stdout).toMatch(/^second\s+passed\s+holdout pass/m);
	expect(result.stdout).not.toMatch(/^first\s+passed/m);
	expect(result.stdout).toContain("2/2 solved");
	const saved = listRuns(runs);
	expect(saved).toHaveLength(1);
	expect(saved[0]).toMatchObject({ runId: pending.runId, recovery: { reused: 1 } });
	expect(saved[0].attempts.map((a) => a.taskId)).toEqual(["first", "second"]);
	expect(listPendingRuns(runs)).toEqual([]);
	expect(lab("resume", pending.runId, ...flags).status).toBe(2);
	expect(readFileSync(counter, "utf8")).toBe("first\nsecond\n");
});
