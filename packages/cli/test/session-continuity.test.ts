import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const localModel = ["--model", "ollama/session-test"];

function terminal(provider: "script" | "local" = "script", tokensPerSecond?: number) {
	const home = mkdtempSync(join(tmpdir(), "bedrock-session-home-"));
	const workspace = mkdtempSync(join(tmpdir(), "bedrock-session-work-"));
	roots.push(home, workspace);
	const sessions = join(home, ".sessions");
	const script = join(home, "script.json");
	const trace = join(home, "requests.jsonl");
	writeFileSync(
		script,
		JSON.stringify({
			steps: [
				{ text: tokensPerSecond ? "Scripted answer. ".repeat(40) : "Scripted answer" },
				{ text: "A second scripted answer" },
			],
			tokensPerSecond,
		}),
	);

	// Pipes carry deterministic key sequences. The CLI and pi-tui still drive the whole interactive lifecycle.
	const run = async (args: string[], steps: [string, string][] = [], expectedCode = 0) => {
		const child = spawn(
			process.execPath,
			[
				"--conditions=bedrock-source",
				"--import",
				"data:text/javascript,process.stdin.isTTY=process.stdout.isTTY=true",
				...(provider === "local" ? ["--import", join(import.meta.dirname, "session-provider.ts")] : []),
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
					BEDROCK_SCRIPT: provider === "script" ? script : undefined,
					SESSION_TRACE: trace,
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
		expect(code, errors + output).toBe(expectedCode);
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
		setSteps: (steps: unknown[]) => writeFileSync(script, JSON.stringify({ steps })),
		seed,
		run,
		requests: () =>
			readFileSync(trace, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { role: string; content: unknown }[]),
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
				["Press Enter to resume", "\x03\x03\x03\x03"],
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
	it("reuses an unfinished mission exactly once, then gives the next goal its own archive", async () => {
		const app = terminal();
		const source = app.seed("mission", "Audit the scheduler");
		await app.run(
			[],
			[
				["Bedrock", `/resume ${source.meta.sessionId}\r`],
				["Press Enter to resume", "\r"],
				["Scripted answer", "Check the formatter\r"],
				["Scripted answer", "/quit\r"],
			],
		);
		const resumed = app.load(source.meta.sessionId);
		expect(resumed?.meta.parentSessionId).toBeUndefined();
		expect(resumed?.meta.createdAt).toBe(source.meta.createdAt);
		expect(resumed?.meta.missionId).not.toBe(source.meta.missionId);
		expect(resumed?.lastGoal).toBe(source.lastGoal);
		expect(resumed?.fullTranscript).toContain("assistant: Scripted answer");
		expect(
			app
				.list()
				.map((item) => item.title)
				.sort(),
		).toEqual(["Audit the scheduler", "Check the formatter"]);
	});

	it("starts a separate mission if the restored goal is replaced", async () => {
		const app = terminal();
		const source = app.seed("mission", "Preserve the audit");
		await app.run(
			[],
			[
				["Bedrock", `/resume ${source.meta.sessionId}\r`],
				["Press Enter to resume", "\x15Write release notes\r"],
				["Scripted answer", "/quit\r"],
			],
		);
		expect(app.load(source.meta.sessionId)).toEqual(source);
		expect(app.list()).toHaveLength(2);
	});

	it("runs a named fork with the original goal while keeping the parent unchanged", async () => {
		const app = terminal();
		const parent = app.seed("mission", "Audit the cache");
		await app.run(
			[],
			[
				["Bedrock", `/resume ${parent.meta.sessionId}\r`],
				["Press Enter to resume", "\x15/fork Alternative strategy\r"],
				["forked live session", "\r"],
				["Scripted answer", "/quit\r"],
			],
		);
		expect(app.load(parent.meta.sessionId)).toEqual(parent);
		const child = app.list().find((item) => item.parentSessionId === parent.meta.sessionId);
		expect(child?.title).toBe("Alternative strategy");
		expect(child?.missionId).not.toBe(parent.meta.missionId);
		expect(child && app.load(child.sessionId)?.lastGoal).toBe(parent.lastGoal);
	});

	it("keeps an edited mission linked to its parent when forking from Quick", async () => {
		const app = terminal();
		const parent = app.seed("mission", "Audit scheduler");
		await app.run(
			["quick"],
			[
				["Bedrock", `/fork ${parent.meta.sessionId}\r`],
				["Press Enter to run this fork", "\x15Audit scheduler in parallel\r"],
				["Scripted answer", "/quit\r"],
			],
		);
		expect(app.list()).toHaveLength(2);
		const child = app.list().find((item) => item.parentSessionId === parent.meta.sessionId);
		expect(child && app.load(child.sessionId)?.lastGoal).toBe("Audit scheduler in parallel");
	});

	it("sends compact Quick history through the provider adapter when resuming", async () => {
		const app = terminal("local");
		await app.run(["quick", "--no-tui", ...localModel, "Keep the cache key"]);
		await app.run(["quick", "--no-tui", ...localModel, "--resume", "Continue"]);
		const requests = app.requests();
		expect(requests).toHaveLength(2);
		expect(requests[1].map((message) => message.role)).toEqual(["user", "assistant", "user"]);
		expect(JSON.stringify(requests[1][0].content)).toContain("Keep the cache key");
		expect(JSON.stringify(requests[1][1].content)).toContain("Local reply");
		expect(JSON.stringify(requests[1][2].content)).toContain("Continue");
		expect(app.list()[0].status).toBe("finished");
	});

	it("returns failure and records the failed turn when the adapter reports an error", async () => {
		const app = terminal("local");
		await app.run(["quick", "--no-tui", ...localModel, "Simulate failure"], [], 1);
		expect(app.list()[0].status).toBe("failed");
	});

	it("keeps the failed outcome when leaving Quick after a provider error", async () => {
		const app = terminal("local");
		await app.run(["quick", ...localModel, "Simulate failure"], [["Fixture rejected the turn", "/quit\r"]]);
		expect(app.list()[0].status).toBe("failed");
	});

	it("attaches a launch prompt to the latest Quick chat even after a newer mission", async () => {
		const app = terminal("local");
		await app.run(["quick", "--no-tui", ...localModel, "Inspect the scheduler"]);
		const original = app.list()[0];
		const mission = app.seed("mission", "Newer mission");
		await app.run(["quick", "--resume", ...localModel, "Continue"], [["ready · /help", "/quit\r"]]);
		const resumed = app.load(original.sessionId);
		expect(resumed?.meta.turns).toBe(2);
		expect(resumed?.meta.createdAt).toBe(original.createdAt);
		expect(resumed?.meta.title).toBe(original.title);
		expect(app.list()).toHaveLength(2);
		expect(app.load(mission.meta.sessionId)).toEqual(mission);
		const requests = app.requests();
		expect(requests).toHaveLength(2);
		expect(requests[1].map((message) => message.role)).toEqual(["user", "assistant", "user"]);
		expect(JSON.stringify(requests[1][0])).toContain(original.title);
		expect(JSON.stringify(requests[1][2])).toContain("Continue");
	});

	it("reads a Quick archive without calling the provider or rewriting it on exit", async () => {
		const app = terminal("local");
		await app.run(["quick", "--no-tui", ...localModel, "Keep this chat intact"]);
		const original = app.load(app.list()[0].sessionId);
		await app.run(
			["quick", ...localModel],
			[
				["Bedrock", `/resume ${original?.meta.sessionId}\r`],
				["Keep this chat intact", "/quit\r"],
			],
		);
		expect(app.requests()).toHaveLength(1);
		expect(app.load(app.list()[0].sessionId)).toEqual(original);
	});

	it("leaves the right cost and history on each side of a live fork", async () => {
		const app = terminal();
		const source = app.seed("quick", "Base of the chat");
		await app.run(
			["quick", "--resume", "Inspect it"],
			[
				["ready · /help", "/fork Alternative\r"],
				["forked live session", "Try another way\r"],
				["ready · /help", "/quit\r"],
			],
		);
		const parent = app.load(source.meta.sessionId);
		expect(parent?.meta.costUsd).toBe(source.meta.costUsd);
		expect(parent?.meta.status).toBe("finished");
		expect(parent?.meta.turns).toBe(2);
		const branch = app.list().find((entry) => entry.parentSessionId === source.meta.sessionId);
		expect(branch?.title).toBe("Alternative");
		expect(branch?.createdAt).not.toBe(source.meta.createdAt);
		expect(branch?.turns).toBe(3);
		expect(branch?.forkedFromMessages).toBe(parent?.messages.length);
		expect(branch?.costUsd).toBe(0);
	});

	it("keeps prior spending and fork metadata through a headless continuation", async () => {
		const app = terminal();
		const source = app.seed("quick", "Important context");
		await app.run(["quick", "--no-tui", "--resume", "Review"]);
		const parent = app.load(source.meta.sessionId);
		expect(parent?.meta.costUsd).toBe(source.meta.costUsd);
		await app.run(["fork", source.meta.sessionId]);
		await app.run(["quick", "--no-tui", "--resume", "Review alternative"]);
		const fork = app.list()[0];
		expect(fork.parentSessionId).toBe(source.meta.sessionId);
		expect(fork.forkedFromMessages).toBe(parent?.messages.length);
		expect(fork.costUsd).toBe(0);
		expect(app.load(source.meta.sessionId)).toEqual(parent);
	});

	it("keeps the cancelled status on exit after an interrupted Quick turn", async () => {
		const app = terminal("script", 12);
		await app.run(
			["quick", "Check the cache"],
			[
				["Scripted", "\x1b"],
				["interrupted · type another prompt", "/quit\r"],
			],
		);
		expect(app.list()[0].status).toBe("cancelled");
	});

	it("treats an unknown saved session ID as a failed lookup and keeps the current chat", async () => {
		const app = terminal();
		const source = app.seed("quick", "Working chat");
		await app.run(
			["quick"],
			[
				["Bedrock", `/resume ${source.meta.sessionId}\r`],
				["Working chat", "/fork ses_not_found\r"],
				["No unique session", "/quit\r"],
			],
		);
		expect(app.list()).toHaveLength(1);
		expect(app.load(source.meta.sessionId)).toEqual(source);
	});

	it("shows both sides of a headless chat without persisting replay banners", async () => {
		const app = terminal("local");
		await app.run(["quick", "--no-tui", ...localModel, "Store the project plan"]);
		const chat = app.list()[0];
		expect(app.load(chat.sessionId)?.transcript).toEqual(["you: Store the project plan", "assistant: Local reply"]);
		await app.run(
			["quick", ...localModel],
			[
				["Bedrock", `/resume ${chat.sessionId}\r`],
				["Local reply", "Inspect the next item\r"],
				["ready · /help", "/quit\r"],
			],
		);
		expect(app.load(chat.sessionId)?.transcript).toEqual([
			"you: Store the project plan",
			"assistant: Local reply",
			"you: Inspect the next item",
			"assistant: Local reply",
		]);
	});
});

it("keeps a manual checkpoint across CLI launches and restores the original requests on demand", async () => {
	const app = terminal("local");
	const text = `${"a".repeat(4200)}keep-exact-instructions${"b".repeat(4200)}`;
	const first = app.seed("quick", "Preserve the original task");
	await app.run(["quick", "--no-tui", ...localModel, "--resume", text]);
	await app.run(["quick", "--no-tui", ...localModel, "--resume", "Use the previous request"]);
	expect(JSON.stringify(app.requests().at(-1))).toContain(text);
	await app.run(
		["quick", ...localModel],
		[
			["Bedrock", `/resume ${first.meta.sessionId}\r`],
			["Use the previous request", "/compact\r"],
			["Context compacted", "/quit\r"],
		],
	);
	const saved = app.load(first.meta.sessionId);
	expect(saved?.compactUntil).toBe(5);
	expect(JSON.stringify(saved?.messages)).toContain(text);
	await app.run(["quick", "--no-tui", ...localModel, "--resume", "Keep working"]);
	const request = JSON.stringify(app.requests().at(-1));
	expect(request).toContain("harness context checkpoint");
	expect(request).toContain("Preserve the original task");
	expect(request).toContain("Keep working");
	expect(request).not.toContain("keep-exact-instructions");
	await app.run(
		["quick", ...localModel],
		[
			["Bedrock", `/resume ${first.meta.sessionId}\r`],
			["Keep working", "/context full\r"],
			["Manual checkpoint removed", "/quit\r"],
		],
	);
	await app.run(["quick", "--no-tui", ...localModel, "--resume", "Show the original"]);
	expect(JSON.stringify(app.requests().at(-1))).toContain(text);
	expect(app.load(first.meta.sessionId)?.compactUntil).toBeUndefined();
}, 20000);

it("restores session tools and skills only in the selected chat and shares project tools across launches", async () => {
	const app = terminal();
	const create = (name: string, scope: string) => ({
		name: "create_extension",
		args: { scope, name, description: "Return n plus one", code: "return input.n + 1" },
	});
	app.setSteps([
		{ tools: [create("next_row", "session"), create("next_page", "project")] },
		{
			tools: [
				{
					name: "save_skill",
					args: {
						name: "check-row",
						description: "Review rows",
						scope: "session",
						body: "Compare adjacent rows.",
					},
				},
			],
		},
		{ text: "Local setup ready" },
	]);
	await app.run(
		["quick", "Configure my workspace"],
		[
			["ready · /help", "/extensions\r"],
			["LIVE EXTENSIONS", "\x1b"],
			["Local setup ready", "/quit\r"],
		],
	);
	const source = app.list()[0];
	app.setSteps([
		{
			tools: [
				{ name: "next_row", args: { input: { n: 41 } } },
				{ name: "next_page", args: { input: { n: 7 } } },
				{ name: "use_skill", args: { name: "check-row" } },
			],
		},
		{ text: "Inspected" },
	]);
	await app.run(["quick", "--resume", "--no-tui", "Continue"]);
	const results = app
		.load(source.sessionId)
		?.messages.filter((m) => m.role === "toolResult")
		.slice(-3);
	expect(results?.map((m) => m.isError)).toEqual([false, false, false]);
	expect(JSON.stringify(results)).toContain("Compare adjacent rows.");
	expect(results?.[0].content).toEqual([{ type: "text", text: "42" }]);
	await app.run(["quick", "--no-tui", "Separate conversation"]);
	const fresh = app.load(app.list()[0].sessionId);
	expect(fresh?.live).toBeUndefined();
	expect(fresh?.messages.filter((m) => m.role === "toolResult").map((m) => m.isError)).toEqual([true, false, true]);
}, 20000);
