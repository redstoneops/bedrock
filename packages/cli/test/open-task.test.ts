import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MissionApp, VirtualTerminal } from "@bedrock/tui";
import { afterEach, beforeEach, expect, it } from "vitest";
import { missionCommand } from "../src/tui-mission.ts";

let home: string;
let workspace: string;
const answer = "Finite samples do not settle the conjecture.";

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "bedrock-open-cli-"));
	workspace = join(home, "project");
	mkdirSync(workspace);
	writeFileSync(join(home, "script.json"), JSON.stringify([{ text: answer }]));
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

function run(...args: string[]) {
	const source = join(import.meta.dirname, "..", "src", "main.ts");
	const result = spawnSync(
		process.execPath,
		["--conditions=bedrock-source", "--disable-warning=ExperimentalWarning", source, ...args],
		{
			cwd: workspace,
			encoding: "utf8",
			timeout: 15_000,
			env: {
				PATH: process.env.PATH,
				HOME: home,
				BEDROCK_HOME: join(home, "config"),
				BEDROCK_SESSIONS_DIR: join(home, "sessions"),
				BEDROCK_SCRIPT: join(home, "script.json"),
			},
		},
	);
	expect(result.error).toBeUndefined();
	return result;
}

it("accepts a quoted multiline prompt and prints its streamed answer exactly once", () => {
	const result = run("Investigate the conjecture.\nExplain the evidence.");
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toContain("== ANSWER ==");
	expect(result.stdout.split(answer)).toHaveLength(2);
	expect(result.stdout).not.toMatch(/UNVERIFIED|FAILED|PASSED|0\/0|--gate|draft acceptance/);
});

it("accepts --goal without run on a pipe and retains the verified-only JSON exit contract", () => {
	const result = run("--goal", "Explain", "--json");
	expect(result.status, result.stderr).toBe(1);
	const final = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}");
	expect(final).toMatchObject({ type: "result", finalState: "unverified", review: { summary: answer, files: [] } });
});

it("keeps typos from starting a mission", () => {
	const result = run("modles", "--goal", "Unexpected work");
	expect(result.status).toBe(2);
	expect(result.stderr).toContain('unknown command "modles"');
	expect(readdirSync(workspace)).toEqual([]);
});

it("keeps strict mode explicit and never falls back to real models when the script runs out", () => {
	const result = run("--goal", "Study this case", "--strict-gate", "--turns", "3", "--max-attempts", "1");
	expect(result.status, result.stderr).toBe(1);
	expect(result.stdout).toContain("== UNVERIFIED ==");
	expect(result.stdout).toContain("No more faux responses queued");
	expect(result.stdout + result.stderr).not.toMatch(/switching to|== ANSWER ==|== FOR REVIEW ==/);
});

it("previews open work without requiring a gate, and respects requested and detected checks", () => {
	const app = new MissionApp({ terminal: new VirtualTerminal(92, 25), tickMs: 0 });
	function preview(options = {}) {
		missionCommand(app, "plan", "Inspect this note", { workspace, ...options });
		return app.view.panel?.lines.join("\n");
	}
	expect(preview()).toContain("for review");
	expect(preview()).not.toMatch(/--gate|isolated workspace/);
	expect(preview({ strictGate: true })).toContain("Strict mode");
	expect(preview({ checks: ["my-command"] })).toContain("Requested: my-command");
	expect(readdirSync(workspace)).toEqual([]);
	writeFileSync(join(workspace, "lakefile.lean"), "");
	expect(preview()).toContain("lake build");
});

it("shows a coding change, its purpose and shell result in a log without terminal control sequences", () => {
	writeFileSync(
		join(home, "script.json"),
		JSON.stringify([
			{
				tools: [
					{
						name: "code",
						args: { reason: "Registrar a resposta", path: "value.js", content: "console.log(42)\n" },
					},
				],
			},
			{ tools: [{ name: "bash", args: { command: "node value.js", reason: "Conferir o valor" } }] },
			{ text: "Escrevi o arquivo." },
		]),
	);
	const result = run("Salve o valor", "--no-tui");
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toMatch(/Registrar a resposta[\s\S]*\+console.log\(42\)/);
	expect(result.stdout).toMatch(/Conferir o valor[\s\S]*exit 0[\s\S]*42/);
	expect(result.stdout).not.toContain("\x1b");
});

it.each([true, false])("reports interrupted edits and exits unsuccessfully (json=%s)", (json) => {
	writeFileSync(
		join(home, "script.json"),
		JSON.stringify([
			{ tools: [{ name: "code", args: { reason: "Save progress", path: "PROGRESS.md", content: "partial\n" } }] },
		]),
	);
	const result = run("Record initial results", "--turns", "1", json ? "--json" : "--no-tui");
	expect(result.status, result.stderr).toBe(1);
	if (json) {
		const final = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}");
		expect(final.summary).toContain("Turn limit reached after 1 turn.");
		expect(final.partial).toMatchObject({
			reason: "turn-limit",
			location: "workspace",
			turns: 1,
			files: ["PROGRESS.md"],
		});
		expect(final.review).toBeUndefined();
	} else {
		expect(result.stdout).toContain("== UNVERIFIED ==");
		expect(result.stdout).toMatch(
			/Turn limit reached after 1 turn\. No final response\.\nUnfinished changes in this folder\n {2}PROGRESS.md/,
		);
		expect(result.stdout).not.toMatch(/== (?:ANSWER|PASSED|FOR REVIEW) ==/);
	}
});

it("accepts a repair request in a folder with an unfinished package.json", () => {
	writeFileSync(join(workspace, "package.json"), '{"scripts":');
	const result = run("Explain what to do to restore the package manifest.");
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toContain(answer);
	expect(result.stdout + result.stderr).toContain("Could not read package.json");
	expect(result.stdout).not.toContain("PASSED");
});

it("rejects a fractional worker count without creating a mission in the workspace", () => {
	const result = run("--parallel=0.5", "Check a spreadsheet");
	expect(result.status).toBe(2);
	expect(result.stderr).toContain("--parallel expects a positive integer");
	expect(result.stdout).toBe("");
	expect(readdirSync(workspace)).toEqual([]);
});
