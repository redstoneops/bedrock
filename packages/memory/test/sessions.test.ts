import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createId } from "@bedrock/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
	canonicalWorkspace,
	compactSessionMessages,
	forkGlobalSession,
	listAllGlobalSessions,
	listProjectSessions,
	loadGlobalSession,
	projectSessionKey,
	quickTranscript,
	saveGlobalSession,
} from "../src/sessions.ts";

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("global sessions (~/.sessions)", () => {
	it("saves compressed, lightweight sessions partitioned by project workspace", () => {
		const sessionsRoot = tempDir("bedrock-sessions-home-");
		const projectA = tempDir("bedrock-proj-a-");
		const projectB = tempDir("bedrock-proj-b-");
		const hugeToolOutput = `${"line\n".repeat(10_000)}`;

		const sidA = createId("session");
		const sidB = createId("session");

		saveGlobalSession(
			{
				meta: {
					sessionId: sidA,
					kind: "quick",
					workspace: projectA,
					title: "fix polynomial fft overflow",
					createdAt: "2026-11-28T10:00:00.000Z",
					updatedAt: "2026-11-28T10:05:00.000Z",
					model: "anthropic/claude-sonnet-4-6",
					turns: 4,
					costUsd: 0.04,
					status: "active",
				},
				messages: [
					{ role: "system", content: "giant system prompt ".repeat(500) },
					{ role: "user", content: "fix polynomial fft overflow" },
					{
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "a".repeat(2_000) },
							{ type: "toolCall", id: "t1", name: "read", arguments: { path: "fft.ts" } },
						],
					},
					{
						role: "toolResult",
						toolCallId: "t1",
						toolName: "read",
						content: [{ type: "text", text: hugeToolOutput }],
						details: { huge: "x".repeat(20_000) },
					},
				],
				transcript: ["you: fix polynomial fft overflow", "Checked fft.ts and fixed carry."],
			},
			sessionsRoot,
		);

		saveGlobalSession(
			{
				meta: {
					sessionId: sidB,
					kind: "mission",
					workspace: projectB,
					title: "refactor scheduler",
					createdAt: "2026-11-28T11:00:00.000Z",
					updatedAt: "2026-11-28T11:10:00.000Z",
					turns: 2,
					costUsd: 0.12,
					status: "passed",
				},
				messages: [{ role: "user", content: "refactor scheduler" }],
			},
			sessionsRoot,
		);

		const aList = listProjectSessions(projectA, sessionsRoot);
		const bList = listProjectSessions(projectB, sessionsRoot);
		expect(aList).toHaveLength(1);
		expect(aList[0].sessionId).toBe(sidA);
		expect(bList).toHaveLength(1);
		expect(bList[0].sessionId).toBe(sidB);
		expect(listAllGlobalSessions(sessionsRoot)).toHaveLength(2);

		const payloadPath = join(sessionsRoot, "projects", projectSessionKey(projectA), "data", `${sidA}.json.gz`);
		expect(statSync(payloadPath).size).toBeLessThan(2_500);

		const loaded = loadGlobalSession(projectA, sidA.slice(0, 10), sessionsRoot);
		expect(loaded).toBeDefined();
		expect(loaded?.messages.every((m) => m.role !== "system")).toBe(true);
		expect(loaded?.transcript).toContain("you: fix polynomial fft overflow");
	});

	it("builds Quick previews from public message text and tool outcomes", () => {
		const lines = quickTranscript([
			{ role: "user", content: "Inspect the module" },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "internal" },
					{ type: "toolCall", name: "read", arguments: { path: "module.ts" } },
				],
			},
			{ role: "toolResult", toolName: "read", content: "large output" },
			{ role: "assistant", content: [{ type: "text", text: "you: quoted prompt" }] },
		]);
		expect(lines).toEqual(["you: Inspect the module", "tool: read · returned", "assistant: you: quoted prompt"]);
	});

	it("keeps the full editable mission goal across resume and fork while bounding previews", () => {
		const sessionsRoot = tempDir("bedrock-sessions-goal-");
		const workspace = tempDir("bedrock-proj-goal-");
		const sessionId = createId("session");
		const goal = `Analyze the cache.\n${"Preserve precisão and 測定.\n".repeat(250)}Keep this final requirement.`;
		const now = new Date().toISOString();
		saveGlobalSession(
			{
				meta: {
					sessionId,
					kind: "mission",
					workspace,
					title: goal,
					createdAt: now,
					updatedAt: now,
					turns: 1,
					costUsd: 0,
					status: "cancelled",
				},
				lastGoal: goal,
				transcript: [`you: ${goal}`],
			},
			sessionsRoot,
		);

		const restored = loadGlobalSession(workspace, sessionId, sessionsRoot);
		expect(restored?.lastGoal).toBe(goal);
		expect(restored?.transcript[0].length).toBeLessThanOrEqual(300);
		expect(listProjectSessions(workspace, sessionsRoot)[0].title.length).toBeLessThanOrEqual(120);
		const child = forkGlobalSession(workspace, sessionId, {}, sessionsRoot);
		expect(child?.lastGoal).toBe(goal);
	});

	it("compacts redundant index updates cleanly and supports hundreds of sessions cheaply", () => {
		const sessionsRoot = tempDir("bedrock-sessions-many-");
		const project = tempDir("bedrock-proj-many-");
		mkdirSync(join(project, "sub"), { recursive: true });
		const messages = compactSessionMessages([
			{ role: "user", content: "hello" },
			{ role: "assistant", content: [{ type: "text", text: "hi" }] },
		]);

		for (let i = 0; i < 60; i++) {
			const sid = `ses_test_${String(i).padStart(3, "0")}`;
			const ts = new Date(1_700_000_000_000 + i * 1000).toISOString();
			saveGlobalSession(
				{
					meta: {
						sessionId: sid,
						kind: "quick",
						workspace: project,
						title: `session ${i}`,
						createdAt: ts,
						updatedAt: ts,
						turns: i,
						costUsd: i * 0.01,
						status: "finished",
					},
					messages,
					maxSessionsPerProject: 40,
				},
				sessionsRoot,
			);
		}

		const listed = listProjectSessions(canonicalWorkspace(project), sessionsRoot);
		expect(listed).toHaveLength(40);
		expect(listed[0].sessionId).toBe("ses_test_059");
		expect(listed.at(-1)?.sessionId).toBe("ses_test_020");
	});

	it("forks an existing session into a linked branch without mutating the parent", () => {
		const sessionsRoot = tempDir("bedrock-sessions-fork-");
		const project = tempDir("bedrock-proj-fork-");
		const parentId = createId("session");
		saveGlobalSession(
			{
				meta: {
					sessionId: parentId,
					kind: "quick",
					workspace: project,
					title: "optimize ntt",
					createdAt: "2026-11-28T09:00:00.000Z",
					updatedAt: "2026-11-28T09:05:00.000Z",
					model: "openai/gpt-5",
					turns: 3,
					costUsd: 0.25,
					status: "active",
				},
				messages: [
					{ role: "user", content: "step 1" },
					{ role: "assistant", content: [{ type: "text", text: "done 1" }] },
					{ role: "user", content: "step 2" },
				],
				transcript: ["you: step 1", "done 1", "you: step 2"],
			},
			sessionsRoot,
		);

		const forked = forkGlobalSession(project, parentId, { title: "barrett branch", upToMessages: 2 }, sessionsRoot);
		expect(forked).toBeDefined();
		expect(forked?.meta.sessionId).not.toBe(parentId);
		expect(forked?.meta.parentSessionId).toBe(parentId);
		expect(forked?.meta.title).toBe("barrett branch");
		expect(forked?.meta.forkedFromMessages).toBe(2);
		expect(forked?.messages).toHaveLength(2);
		expect(forked?.meta.turns).toBe(1);
		expect(forked?.transcript).toEqual(["you: step 1", "assistant: done 1"]);

		const parentAfter = loadGlobalSession(project, parentId, sessionsRoot);
		expect(parentAfter?.messages).toHaveLength(3);
		expect(listProjectSessions(project, sessionsRoot)).toHaveLength(2);

		const empty = forkGlobalSession(project, parentId, { upToMessages: 0 }, sessionsRoot);
		expect(empty?.messages).toEqual([]);
		expect(empty?.transcript).toEqual([]);
		expect(empty?.meta.turns).toBe(0);
	});

	it("ignores corrupted payload files safely instead of throwing", () => {
		const sessionsRoot = tempDir("bedrock-sessions-corrupt-");
		const project = tempDir("bedrock-proj-corrupt-");
		const sid = createId("session");
		const dataDir = join(sessionsRoot, "projects", projectSessionKey(project), "data");
		mkdirSync(dataDir, { recursive: true });
		writeFileSync(join(dataDir, `${sid}.json.gz`), "not gzip", "utf8");
		expect(loadGlobalSession(project, sid, sessionsRoot)).toBeUndefined();
	});
});
