import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ai } from "@bedrock/ai";
import { ArtifactStore } from "@bedrock/context";
import { type BedrockEvent, createId, defaultConfig } from "@bedrock/protocol";
import { Sandbox } from "@bedrock/sandbox";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	createAssistantMessageEventStream,
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxThinking,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { AutoImprove } from "../src/auto-improve.ts";
import { QuickSession } from "../src/quick.ts";
import { discoverProjectSkills, readContextFiles } from "../src/scout.ts";

describe("QuickSession", () => {
	it("keeps background jobs across prompts, reports completion, and cancels them on close", async () => {
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const events: BedrockEvent[] = [];
		const session = new QuickSession({
			ai: new Ai({ config: defaultConfig(), models }),
			workspace: process.cwd(),
			sandbox: new Sandbox({ workspace: process.cwd(), preset: "yolo", autonomous: true }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			onEvent: (event) => events.push(event),
		});
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "printf final-output", background: true })]),
			fauxAssistantMessage("Started"),
			fauxAssistantMessage([fauxToolCall("task", { action: "wait", id: "task-1" })]),
			fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30", background: true })]),
			fauxAssistantMessage("Working"),
		]);
		try {
			await session.send("Start one command");
			await session.send("Wait and launch another");
			expect(session.jobs.output("task-1")).toContain("final-output");
			expect(events.some((e) => e.type === "notice" && e.text.includes("task-1 · bash completed · exit 0"))).toBe(
				true,
			);
			expect(session.jobs.list()[1]?.status).toBe("running");
		} finally {
			await session.close();
		}
		expect(session.jobs.list()[1]?.status).toBe("cancelled");
		await expect(session.send("More")).rejects.toThrow("closed");
	});

	it("forwards activity between tools and text without disclosing private blocks", async () => {
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage([fauxThinking("internal note"), fauxToolCall("ask", { question: "Which port?" })]),
			fauxAssistantMessage([fauxThinking("internal note"), fauxText("Using port 5432.")]),
		]);
		const events: BedrockEvent[] = [];
		const session = new QuickSession({
			ai: new Ai({ config: defaultConfig(), models }),
			workspace: process.cwd(),
			sandbox: new Sandbox({ workspace: process.cwd(), preset: "yolo", autonomous: true }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			onEvent: (event) => events.push(event),
			ask: async () => "5432",
		});
		await session.send("Check the port");
		const phases = events.filter((e) => e.type === "worker_activity");
		expect(phases.map((e) => e.activity)).toEqual(["waiting", "thinking", "waiting", "thinking", "responding"]);
		for (const phase of phases) {
			expect(phase).toEqual({
				type: "worker_activity",
				workerId: session.workerId,
				missionId: session.missionId,
				activity: phase.activity,
				at: expect.any(String),
			});
		}
		expect(JSON.stringify(events)).not.toContain("internal note");
		expect(
			events
				.filter((e) => e.type === "assistant_delta")
				.map((e) => e.text)
				.join(""),
		).toBe("Using port 5432.");
	});

	it("continues running without stopping after asking the user for an action/reply", async () => {
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const promptsSeen: string[] = [];
		faux.setResponses([
			fauxAssistantMessage([
				fauxToolCall("ask", {
					question: "Please start Postgres locally and tell me the port.",
					options: ["Running on 5432", "Skip Postgres"],
				}),
			]),
			(context) => {
				promptsSeen.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("Connected to port 5433 and verified.");
			},
		]);
		const ai = new Ai({ config: defaultConfig(), models });
		const asked: Array<{ question: string; options?: string[] }> = [];
		const replies: string[] = [];

		const session = new QuickSession({
			ai,
			workspace: process.cwd(),
			sandbox: new Sandbox({ workspace: process.cwd(), preset: "yolo", autonomous: true }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			onEvent: (event) => {
				if (event.type === "assistant_delta" && event.text) replies.push(event.text);
			},
			ask: async (question, options) => {
				asked.push({ question, options });
				return "Started Postgres on custom port 5433";
			},
		});

		await session.send("run integration check");
		expect(asked).toEqual([
			{
				question: "Please start Postgres locally and tell me the port.",
				options: ["Running on 5432", "Skip Postgres"],
			},
		]);
		expect(promptsSeen[0]).toContain("Started Postgres on custom port 5433");
		expect(replies.join("")).toContain("Connected to port 5433 and verified.");
	});

	it("restores prior messages and rebinds cleanly when forked", async () => {
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([fauxAssistantMessage("resumed answer noting factorial(5)=120")]);
		const ai = new Ai({ config: defaultConfig(), models });

		const initialMessages: AgentMessage[] = [
			{ role: "user", content: "remember x = 42", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "text", text: "noted x = 42" }],
				api: "openai-responses",
				provider: "faux",
				model: "faux",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2,
			},
		];

		const session = new QuickSession({
			ai,
			workspace: process.cwd(),
			sandbox: new Sandbox({ workspace: process.cwd(), preset: "yolo", autonomous: true }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			onEvent: () => {},
			sessionId: createId("session"),
			initialMessages,
		});

		expect(session.exportMessages()).toHaveLength(2);
		await session.send("what is 5!?");
		expect(session.exportMessages().length).toBeGreaterThanOrEqual(4);

		const originalId = session.sessionId;
		const forkedId = createId("session");
		session.rebindSession(forkedId);
		expect(session.sessionId).toBe(forkedId);
		expect(session.sessionId).not.toBe(originalId);
		expect(session.agent.sessionId).toBe(forkedId);
	});
});

describe("project guidance", () => {
	it("adds the three context files to quick mode alongside a custom prompt", async ({ onTestFinished }) => {
		const workspace = mkdtempSync(join(tmpdir(), "bedrock-quick-context-"));
		onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
		mkdirSync(join(workspace, ".agents"));
		mkdirSync(join(workspace, ".bedrock"));
		writeFileSync(join(workspace, "AGENTS.md"), "Root guide");
		writeFileSync(join(workspace, ".agents", "CONTEXT.md"), "Team guide");
		writeFileSync(join(workspace, ".bedrock", "CONTEXT.md"), "Local guide");
		writeFileSync(join(workspace, "README.md"), "Long introduction");
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		let seen = "";
		faux.setResponses([
			(context) => {
				const system = context.messages.find((message) => message.role === "system");
				seen =
					typeof system?.content === "string"
						? system.content
						: (system?.content.map((item) => item.text).join("") ?? "");
				return fauxAssistantMessage("ready");
			},
		]);
		const session = new QuickSession({
			workspace,
			ai: new Ai({ config: defaultConfig(), models }),
			sandbox: new Sandbox({ workspace, preset: "yolo", autonomous: true }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			onEvent: () => {},
			systemPrompt: "My selected skill",
		});
		await session.send("hello");
		expect(seen).toContain("My selected skill");
		expect(seen).toContain("### AGENTS.md\nRoot guide");
		expect(seen).toContain("### .agents/CONTEXT.md\nTeam guide");
		expect(seen).toContain("### .bedrock/CONTEXT.md\nLocal guide");
		expect(seen).not.toContain("Long introduction");
	});

	it("bounds reads in UTF-8 bytes and ignores directories, binary files and linked instructions", ({
		onTestFinished,
	}) => {
		const workspace = mkdtempSync(join(tmpdir(), "bedrock-context-bytes-"));
		onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
		writeFileSync(join(workspace, "AGENTS.md"), "ééétail");
		writeFileSync(join(workspace, "file.bin"), "a\0b");
		mkdirSync(join(workspace, "dir"));
		if (process.platform !== "win32") {
			symlinkSync("AGENTS.md", join(workspace, "link"));
			symlinkSync("dir", join(workspace, ".agents"));
			writeFileSync(join(workspace, "dir", "CONTEXT.md"), "other");
		}
		expect(readContextFiles(workspace, ["AGENTS.md", "file.bin", "dir", "link", ".agents/CONTEXT.md"], 5)).toBe(
			"### AGENTS.md\néé\n(truncated)",
		);
	});

	it("indexes each project skill once in discovery order", ({ onTestFinished }) => {
		const workspace = mkdtempSync(join(tmpdir(), "bedrock-scout-skills-"));
		onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
		for (const [folder, name] of [
			[".agent", "legacy"],
			[".agents", "shared"],
			[".bedrock", "shared"],
			[".bedrock", "local"],
		]) {
			const target = join(workspace, folder, "skills", name);
			mkdirSync(target, { recursive: true });
			writeFileSync(join(target, "SKILL.md"), `---\nname: ${name}\ndescription: ${folder}\n---\nRead me.`);
		}
		expect(discoverProjectSkills(workspace)).toEqual([
			{ name: "shared", description: ".agents", path: ".agents/skills/shared/SKILL.md" },
			{ name: "local", description: ".bedrock", path: ".bedrock/skills/local/SKILL.md" },
		]);
	});
});

it("ends the current Quick turn after five thinking-only responses and resets for a new user prompt", async () => {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses([
		...Array.from({ length: 5 }, () => fauxAssistantMessage([fauxThinking("private reasoning")])),
		fauxAssistantMessage("Ready."),
	]);
	const events: BedrockEvent[] = [];
	const session = new QuickSession({
		ai: new Ai({ config: defaultConfig(), models }),
		workspace: process.cwd(),
		sandbox: new Sandbox({ workspace: process.cwd(), preset: "yolo", autonomous: true }),
		artifacts: new ArtifactStore({ kind: "memory" }),
		onEvent: (e) => events.push(e),
	});
	await session.send("Work");
	expect(faux.state.callCount).toBe(5);
	expect(session.lastTurnStatus).toBe("failed");
	expect(events.some((e) => e.type === "advisor_note" && e.note.tag === "blocker")).toBe(true);
	expect(JSON.stringify(events)).not.toContain("private reasoning");
	await session.send("Try a different approach");
	expect(session.lastTurnStatus).toBe("finished");
	expect(faux.state.callCount).toBe(6);
});

it.each([
	[fauxAssistantMessage([]), "empty response"],
	[fauxAssistantMessage("  \n  "), "empty response"],
	[fauxAssistantMessage("partial answer", { stopReason: "length" }), "token limit"],
	[fauxAssistantMessage("", { stopReason: "toolUse" }), "no tool call"],
])("reports a silent or incomplete response and accepts the next prompt (#%#)", async (message, reason) => {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses([message, fauxAssistantMessage("Recovered")]);
	const events: BedrockEvent[] = [];
	const session = new QuickSession({
		ai: new Ai({ config: defaultConfig(), models }),
		workspace: process.cwd(),
		sandbox: new Sandbox({ workspace: process.cwd(), preset: "yolo", autonomous: true }),
		artifacts: new ArtifactStore({ kind: "memory" }),
		onEvent: (event) => events.push(event),
	});
	try {
		await session.send("Work");
		expect(session.busy).toBe(false);
		expect(session.lastTurnStatus).toBe("failed");
		expect(events.filter((e) => e.type === "notice" && e.level === "error")).toEqual([
			expect.objectContaining({ text: expect.stringContaining(reason) }),
		]);
		expect(faux.state.callCount).toBe(1);
		await session.send("Try again");
		expect(session.lastTurnStatus).toBe("finished");
		expect(faux.state.callCount).toBe(2);
	} finally {
		await session.close();
	}
});

it.each(["end", "done", "deltas"])("renders public final text exactly once with %s", async (mode) => {
	const models = createModels();
	models.setProvider(fauxProvider().provider);
	const message = fauxAssistantMessage([fauxThinking("private note"), fauxText("Final answer")]);
	vi.spyOn(models, "streamSimple").mockImplementation(() => {
		const stream = createAssistantMessageEventStream();
		if (mode === "deltas") {
			stream.push({ type: "start", partial: message });
			stream.push({ type: "text_delta", contentIndex: 1, delta: "Final answer", partial: message });
		}
		if (mode === "end") stream.end(message);
		else stream.push({ type: "done", reason: "stop", message });
		return stream;
	});
	const events: BedrockEvent[] = [];
	const session = new QuickSession({
		ai: new Ai({ config: defaultConfig(), models }),
		workspace: process.cwd(),
		sandbox: new Sandbox({ workspace: process.cwd(), preset: "yolo", autonomous: true }),
		artifacts: new ArtifactStore({ kind: "memory" }),
		onEvent: (event) => events.push(event),
	});
	try {
		await session.send("Work");
		expect(session.lastTurnStatus).toBe("finished");
		expect(
			events
				.filter((e) => e.type === "assistant_delta")
				.map((e) => e.text)
				.join(""),
		).toBe("Final answer");
		expect(JSON.stringify(events)).not.toContain("private note");
	} finally {
		await session.close();
	}
});

it("advances a Quick review only on a complete visible response with no pending user input", async () => {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const session = new QuickSession({
		ai: new Ai({ config: defaultConfig(), models }),
		workspace: process.cwd(),
		sandbox: new Sandbox({ workspace: process.cwd(), preset: "yolo", autonomous: true }),
		artifacts: new ArtifactStore({ kind: "memory" }),
		onEvent: () => {},
	});
	session.autoImprove = new AutoImprove("Work", 2);
	const advance = vi.spyOn(session.autoImprove, "advance");
	faux.setResponses([
		fauxAssistantMessage(" "),
		fauxAssistantMessage("Cut short", { stopReason: "length" }),
		() => {
			session.agent.steer({ role: "user", content: "New instructions", timestamp: Date.now() });
			return fauxAssistantMessage("Superseded");
		},
		fauxAssistantMessage([fauxText("Looking"), fauxToolCall("ls", { path: "." })]),
		fauxAssistantMessage([fauxThinking("private"), fauxText("First delivery")]),
		fauxAssistantMessage("Check the edge cases"),
		fauxAssistantMessage("Final delivery"),
	]);
	try {
		await session.send("No output");
		await session.send("Truncated");
		expect(advance).not.toHaveBeenCalled();
		await session.send("Work");
		expect(advance.mock.calls.map((call) => call[2])).toEqual(["First delivery", "Final delivery"]);
		expect(session.lastTurnStatus).toBe("finished");
		expect(faux.state.callCount).toBe(7);
	} finally {
		await session.close();
	}
});
