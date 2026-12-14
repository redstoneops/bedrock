import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { type GlobalSessionKind, listProjectSessions, loadGlobalSession, saveGlobalSession } from "@bedrock/memory";
import { createId } from "@bedrock/protocol";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function terminal() {
	const home = mkdtempSync(join(tmpdir(), "bedrock-session-home-"));
	const workspace = mkdtempSync(join(tmpdir(), "bedrock-session-work-"));
	roots.push(home, workspace);
	const sessions = join(home, ".sessions");
	const script = join(home, "script.json");
	writeFileSync(script, JSON.stringify({ steps: [{ text: "Scripted answer" }] }));

	// Pipes carry deterministic key sequences. The CLI and pi-tui still drive the whole interactive lifecycle.
	const run = async (args: string[], steps: [string, string][]) => {
		const child = spawn(
			process.execPath,
			[
				"--conditions=bedrock-source",
				"--import",
				"data:text/javascript,process.stdin.isTTY=process.stdout.isTTY=true",
				join(import.meta.dirname, "../src/main.ts"),
				...args,
			],
			{
				cwd: workspace,
				env: {
					PATH: process.env.PATH,
					HOME: home,
					BEDROCK_HOME: join(home, ".bedrock"),
					BEDROCK_SESSIONS_DIR: sessions,
					BEDROCK_SCRIPT: script,
					BEDROCK_REDUCED_MOTION: "1",
					TERM: "xterm-256color",
					LINES: "36",
					COLUMNS: "110",
				},
				timeout: 12_000,
			},
		);
		let output = "";
		let errors = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			output += stripVTControlCharacters(chunk);
			const next = steps[0];
			if (!next || !output.includes(next[0])) return;
			steps.shift();
			output = "";
			child.stdin.write(next[1]);
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			errors += chunk;
		});
		const [code] = await once(child, "close");
		expect(code, errors + output).toBe(0);
		expect(steps, output).toEqual([]);
	};
	const seed = (kind: GlobalSessionKind, title: string) => {
		const now = new Date().toISOString();
		return saveGlobalSession(
			{
				meta: {
					kind,
					title,
					workspace,
					sessionId: createId("session"),
					createdAt: now,
					updatedAt: now,
					turns: 1,
					costUsd: 0.42,
					status: kind === "mission" ? "cancelled" : "finished",
					missionId: kind === "mission" ? createId("mission") : undefined,
				},
				messages: kind === "quick" ? [{ role: "user", content: title, timestamp: Date.now() }] : [],
				transcript: [`you: ${title}`],
				lastGoal: kind === "mission" ? title : undefined,
			},
			sessions,
		);
	};
	return {
		seed,
		run,
		load: (id: string) => loadGlobalSession(workspace, id, sessions),
		list: () => listProjectSessions(workspace, sessions),
	};
}

describe("session continuity in the CLI", () => {
	it("opens a mission from Quick in Mission Control without changing the archive", async () => {
		const app = terminal();
		const mission = app.seed("mission", "Continue the audit");
		await app.run(
			["quick"],
			[
				["Bedrock", `/resume ${mission.meta.sessionId}\r`],
				["Press Enter to resume", "\x03\x03"],
			],
		);
		expect(app.load(mission.meta.sessionId)).toEqual(mission);
		expect(app.list()).toHaveLength(1);
	});

	it("opens Quick from Mission Control without submitting the old CLI goal as a new turn", async () => {
		const app = terminal();
		const quick = app.seed("quick", "Saved chat");
		await app.run(
			["run", "Different mission"],
			[
				["Scripted answer", `/resume ${quick.meta.sessionId}\r`],
				["Saved chat", "/quit\r"],
			],
		);
		const saved = app.load(quick.meta.sessionId);
		expect(saved?.meta.title).toBe(quick.meta.title);
		expect(saved?.messages).toEqual(quick.messages);
		expect(
			app
				.list()
				.map((item) => item.kind)
				.sort(),
		).toEqual(["mission", "quick"]);
	});
});
