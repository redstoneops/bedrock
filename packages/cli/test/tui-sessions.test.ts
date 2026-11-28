import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type GlobalSessionPayload, listProjectSessions, loadGlobalSession, saveGlobalSession } from "@bedrock/memory";
import { createId } from "@bedrock/protocol";
import { MissionApp, VirtualTerminal } from "@bedrock/tui";
import { afterEach, describe, expect, it } from "vitest";
import { tuiSessions } from "../src/tui-sessions.ts";

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function typeLine(terminal: VirtualTerminal, text: string): void {
	for (const char of text) terminal.type(char);
	terminal.type("\r");
}

describe("tuiSessions (/resume and /fork)", () => {
	it("shows saved project sessions on /resume and restores the selected one", async () => {
		const workspace = tempDir("bedrock-tui-ses-ws-");
		const sessionsRoot = tempDir("bedrock-tui-ses-home-");
		const s1 = createId("session");
		const s2 = createId("session");

		saveGlobalSession(
			{
				meta: {
					sessionId: s1,
					kind: "quick",
					workspace,
					title: "older math solver",
					createdAt: "2026-11-28T08:00:00.000Z",
					updatedAt: "2026-11-28T08:01:00.000Z",
					turns: 2,
					costUsd: 0.01,
					status: "finished",
				},
				messages: [{ role: "user", content: "solve x^2 = 9" }],
				transcript: ["you: solve x^2 = 9", "x = 3 or -3"],
			},
			sessionsRoot,
		);
		saveGlobalSession(
			{
				meta: {
					sessionId: s2,
					kind: "quick",
					workspace,
					title: "latest parser fix",
					createdAt: "2026-11-28T09:00:00.000Z",
					updatedAt: "2026-11-28T09:05:00.000Z",
					turns: 5,
					costUsd: 0.05,
					status: "active",
				},
				messages: [{ role: "user", content: "fix lexer" }],
				transcript: ["you: fix lexer", "Fixed escape handling."],
			},
			sessionsRoot,
		);

		const restored: GlobalSessionPayload[] = [];
		const terminal = new VirtualTerminal(100, 28);
		const app: MissionApp = new MissionApp({
			terminal,
			tickMs: 0,
			onCommand: (cmd, args) => sessions.command(cmd, args),
		});
		const sessions = tuiSessions({
			app,
			workspace,
			sessionsRoot,
			current: () => undefined,
			onRestore: (payload) => restored.push(payload),
		});

		app.start();
		try {
			typeLine(terminal, "/resume");
			await new Promise((r) => setTimeout(r, 15));
			app.tui.renderNow(true);
			const screen = terminal.transcript();
			expect(screen).toContain("latest parser fix");
			expect(screen).toContain("older math solver");

			// Move down to pick older math solver and press Enter.
			terminal.type("\x1b[B");
			terminal.type("\r");
			await new Promise((r) => setTimeout(r, 15));
			expect(restored).toHaveLength(1);
			expect(restored[0].meta.sessionId).toBe(s1);
			expect(restored[0].messages).toHaveLength(1);
		} finally {
			app.stop();
		}
	});

	it("forks the live session immediately on /fork <title> without altering the parent", async () => {
		const workspace = tempDir("bedrock-tui-fork-ws-");
		const sessionsRoot = tempDir("bedrock-tui-fork-home-");
		let liveId: string = createId("session");

		saveGlobalSession(
			{
				meta: {
					sessionId: liveId,
					kind: "quick",
					workspace,
					title: "base quick chat",
					createdAt: "2026-11-28T10:00:00.000Z",
					updatedAt: "2026-11-28T10:02:00.000Z",
					turns: 2,
					costUsd: 0.02,
					status: "active",
				},
				messages: [
					{ role: "user", content: "initial" },
					{ role: "assistant", content: [{ type: "text", text: "ok" }] },
				],
				transcript: ["you: initial", "ok"],
			},
			sessionsRoot,
		);

		const restored: Array<{ id: string; parent?: string; source: string }> = [];
		const terminal = new VirtualTerminal(100, 28);
		const app: MissionApp = new MissionApp({
			terminal,
			tickMs: 0,
			onCommand: (cmd, args) => sessions.command(cmd, args),
		});
		const sessions = tuiSessions({
			app,
			workspace,
			sessionsRoot,
			current: () => ({ sessionId: liveId }),
			onRestore: (payload, source) => {
				liveId = payload.meta.sessionId;
				restored.push({ id: payload.meta.sessionId, parent: payload.meta.parentSessionId, source });
			},
		});

		app.start();
		try {
			typeLine(terminal, "/fork experimental branch");
			await new Promise((r) => setTimeout(r, 20));
			expect(restored).toHaveLength(1);
			expect(restored[0].source).toBe("fork");
			expect(restored[0].parent).toBeDefined();
			expect(restored[0].id).not.toBe(restored[0].parent);

			const all = listProjectSessions(workspace, sessionsRoot);
			expect(all).toHaveLength(2);
			expect(all[0].title).toBe("experimental branch");
			expect(loadGlobalSession(workspace, restored[0].parent!, sessionsRoot)).toBeDefined();
		} finally {
			app.stop();
		}
	});
});

describe("CLI ~/.sessions persistence, sessions list, --resume and fork", () => {
	it("persists sessions from headless processes into BEDROCK_SESSIONS_DIR and forks via CLI", () => {
		const workspace = tempDir("bedrock-cli-ses-ws-");
		const sessionsRoot = tempDir("bedrock-cli-ses-home-");
		const homeRoot = tempDir("bedrock-cli-home-");
		const scriptPath = join(workspace, "script.json");
		writeFileSync(
			scriptPath,
			JSON.stringify({
				steps: [{ text: "initial reply saved" }, { text: "resumed reply saved" }],
			}),
			"utf8",
		);
		const bin = join(import.meta.dirname, "..", "bin", "bedrock.js");
		const env = {
			...process.env,
			HOME: homeRoot,
			BEDROCK_HOME: join(homeRoot, ".bedrock"),
			BEDROCK_SESSIONS_DIR: sessionsRoot,
			BEDROCK_SCRIPT: scriptPath,
			ANTHROPIC_API_KEY: "",
			OPENAI_API_KEY: "",
			BRAVE_SEARCH_API_KEY: "",
		};

		const runQuick = spawnSync(process.execPath, [bin, "quick", "--no-tui", "hello", "world"], {
			cwd: workspace,
			env,
			encoding: "utf8",
			timeout: 30_000,
		});
		expect(runQuick.status).toBe(0);

		const recorded = listProjectSessions(workspace, sessionsRoot);
		expect(recorded).toHaveLength(1);
		expect(recorded[0].title).toContain("hello world");

		const resumed = spawnSync(process.execPath, [bin, "quick", "--no-tui", "--resume", "follow", "up"], {
			cwd: workspace,
			env,
			encoding: "utf8",
			timeout: 30_000,
		});
		expect(resumed.status).toBe(0);
		const afterResume = loadGlobalSession(workspace, recorded[0].sessionId, sessionsRoot);
		expect(afterResume?.meta.turns).toBe(2);

		const listed = spawnSync(process.execPath, [bin, "sessions"], {
			cwd: workspace,
			env,
			encoding: "utf8",
			timeout: 15_000,
		});
		expect(listed.status).toBe(0);
		expect(listed.stdout).toContain(recorded[0].sessionId);

		const forked = spawnSync(process.execPath, [bin, "fork", "--goal", "alt branch"], {
			cwd: workspace,
			env,
			encoding: "utf8",
			timeout: 15_000,
		});
		expect(forked.status).toBe(0);
		expect(forked.stdout).toContain(`from ${recorded[0].sessionId}`);
		expect(listProjectSessions(workspace, sessionsRoot)).toHaveLength(2);
	});
});
