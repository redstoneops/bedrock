import { createId } from "@bedrock/protocol";
import { MissionApp, VirtualTerminal } from "@bedrock/tui";
import { expect, it } from "vitest";
import { missionCommand } from "../src/tui-mission.ts";

it("routes /goal to the mission start, guards a busy run and displays the recorded plan", () => {
	const terminal = new VirtualTerminal(100, 28);
	const goals: string[] = [];
	const app: MissionApp = new MissionApp({
		terminal,
		tickMs: 0,
		onCommand: (command, args) =>
			missionCommand(app, command, args, {
				workspace: process.cwd(),
				start: (goal) => goals.push(goal),
			}),
	});
	app.start();
	try {
		const submit = (line: string) => {
			for (const char of line) terminal.type(char);
			terminal.type("\r");
		};
		submit("/plan inspect the parser");
		expect(app.view.panel?.title).toContain("NO MODEL CALLS");
		expect(goals).toEqual([]);
		submit("/goal fix the parser");
		const missionId = createId("mission");
		app.apply({ type: "mission_start", missionId, goal: goals[0], workspace: "/test", at: "t" });
		submit("/goal should not start a second mission");
		expect(goals).toEqual(["fix the parser"]);
		const id = createId("strategy");
		app.apply({
			type: "strategy_node",
			missionId,
			at: "t",
			node: {
				id,
				title: "reproduce first",
				status: "running",
				hypothesis: "isolate the failing case",
				risks: [],
				children: [],
			},
		});
		submit("/plan");
		expect(app.view.panel?.lines).toContain("[running] reproduce first");
	} finally {
		app.stop();
	}
});

it("answers /btw from the transcript while busy, without submitting a steer", async () => {
	const { Ai } = await import("@bedrock/ai");
	const { defaultConfig } = await import("@bedrock/protocol");
	const { createModels, fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
	const { btwCommand } = await import("../src/btw.ts");
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	let prompt = "";
	faux.setResponses([
		(context) => {
			prompt = JSON.stringify(context.messages);
			return fauxAssistantMessage("It is running the parser tests.");
		},
	]);
	const ai = new Ai({ config: defaultConfig(), models });
	const terminal = new VirtualTerminal(100, 28);
	const submitted: string[] = [];
	const app: MissionApp = new MissionApp({
		terminal,
		tickMs: 0,
		onSubmit: (text) => submitted.push(text),
		onCommand: (command, args) => btwCommand(app, command, args, async () => ai),
	});
	app.start();
	try {
		app.setBusy(true);
		app.note("$ npm test -- parser");
		for (const char of "/btw what is it doing?") terminal.type(char);
		terminal.type("\r");
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(submitted).toEqual([]);
		expect(prompt).toContain("npm test -- parser");
		expect(terminal.writes.join("")).toContain("It is running the parser tests.");
		expect(app.view.conversation.at(-1)?.text).toBe("$ npm test -- parser");
		terminal.type("\x1b");
		terminal.type("\x1b");
		terminal.type("\x1b");
		expect(app.view.interrupted).toBe(false);
	} finally {
		app.stop();
	}
});

it("maintains an isolated multi-turn /sidechat conversation about the live task", async () => {
	const { Ai } = await import("@bedrock/ai");
	const { defaultConfig } = await import("@bedrock/protocol");
	const { createModels, fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");
	const { createSideChat } = await import("../src/sidechat.ts");
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const seenPrompts: string[] = [];
	faux.setResponses([
		(context) => {
			seenPrompts.push(JSON.stringify(context.messages));
			return fauxAssistantMessage("It is modifying src/ntt.ts because test_carry failed.");
		},
		(context) => {
			seenPrompts.push(JSON.stringify(context.messages));
			return fauxAssistantMessage("Only src/ntt.ts needs work; checks still show test_carry failing.");
		},
	]);
	const ai = new Ai({ config: defaultConfig(), models });
	const submitted: string[] = [];
	const terminal = new VirtualTerminal(120, 30);
	const app: MissionApp = new MissionApp({
		terminal,
		tickMs: 0,
		onSubmit: (text) => submitted.push(text),
		onSideChat: (question) => sideChat.ask(question),
	});
	const sideChat = createSideChat(app, async () => ai);
	app.start();
	try {
		app.apply({
			type: "mission_start",
			missionId: createId("mission"),
			goal: "fix NTT carry bug",
			workspace: "/repo",
			at: "t",
		});
		app.note("$ vitest run test_carry -> FAIL");
		const submit = (line: string) => {
			for (const char of line) terminal.type(char);
			terminal.type("\r");
		};
		submit("/sidechat what failed?");
		await new Promise((r) => setTimeout(r, 30));
		expect(submitted).toEqual([]);
		expect(seenPrompts[0]).toContain("fix NTT carry bug");
		expect(seenPrompts[0]).toContain("test_carry");
		expect(app.view.sideChat.messages.at(-1)?.text).toContain("src/ntt.ts");

		submit("which file?");
		await new Promise((r) => setTimeout(r, 30));
		expect(submitted).toEqual([]);
		expect(seenPrompts[1]).toContain("It is modifying src/ntt.ts because test_carry failed.");
		expect(app.view.sideChat.messages.filter((m) => m.role === "assistant")).toHaveLength(2);
	} finally {
		app.stop();
	}
});

it("persists /model globally across all roles and updates app.view.model immediately", async () => {
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { vi } = await import("vitest");
	const { defaultConfig, ROLES } = await import("@bedrock/protocol");
	const { createModels, fauxProvider } = await import("@earendil-works/pi-ai");
	const { applyGlobalModel, loadConfig } = await import("../src/config.ts");
	const { tuiAccount } = await import("../src/tui-account.ts");

	const home = mkdtempSync(join(tmpdir(), "bedrock-model-home-"));
	vi.stubEnv("BEDROCK_HOME", home);
	try {
		const models = createModels();
		const faux = fauxProvider();
		models.setProvider(faux.provider);
		const targetModel = `faux/${models.getModels("faux")[0].id}`;
		const cfg = defaultConfig();
		const terminal = new VirtualTerminal(100, 28);
		const app: MissionApp = new MissionApp({
			terminal,
			tickMs: 0,
			onCommand: (cmd, args) => account.command(cmd, args),
		});
		const account = tuiAccount(app, models, {
			current: () => cfg.roles.roles.worker?.model ?? cfg.roles.default,
			select: (model) => {
				if (model) cfg.roles = applyGlobalModel(cfg.roles, model);
				else cfg.roles = defaultConfig().roles;
			},
		});
		app.start();
		for (const char of `/model ${targetModel}`) terminal.type(char);
		terminal.type("\r");
		await new Promise((r) => setTimeout(r, 40));

		expect(app.view.model).toBe(targetModel);
		for (const role of ROLES) expect(cfg.roles.roles[role].model).toBe(targetModel);
		const reloaded = loadConfig(process.cwd()).config;
		for (const role of ROLES) expect(reloaded.roles.roles[role].model).toBe(targetModel);
		expect(terminal.transcript()).toContain(targetModel);
		app.stop();
	} finally {
		vi.unstubAllEnvs();
		rmSync(home, { recursive: true, force: true });
	}
});

it.each(["mission", "chat"] as const)(
	"marks /cheering-goal as an explicit mission and guards empty or busy requests in %s",
	(layout) => {
		const terminal = new VirtualTerminal(100, 28);
		const goals: Array<[string, boolean]> = [];
		const app: MissionApp = new MissionApp({
			layout,
			terminal,
			tickMs: 0,
			onCommand: (command, args) =>
				missionCommand(app, command, args, {
					workspace: process.cwd(),
					start: (goal, cheering) => goals.push([goal, cheering]),
				}),
		});
		app.start();
		try {
			const submit = (line: string) => {
				for (const char of line) terminal.type(char);
				terminal.type("\r");
			};
			submit("/help cheering");
			expect(app.view.panel?.lines.join("\n")).toContain("/cheering-goal <goal>");
			submit("/cheering-goal");
			submit("/cheering-goal fix the parser");
			app.setBusy(true);
			submit("/cheering-goal duplicate");
			expect(goals).toEqual([["fix the parser", true]]);
		} finally {
			app.stop();
		}
	},
);

it("preserves the complete proof path on compact terminals", () => {
	const terminal = new VirtualTerminal(45, 14);
	const proof = `.bedrock/missions/mis_${"a".repeat(32)}/proof.md`;
	const app = new MissionApp({ terminal, tickMs: 0 });
	app.start();
	try {
		missionCommand(app, "proof", "", { workspace: process.cwd(), proof });
		expect(app.view.panel?.lines.join("")).toBe(proof);
		app.tui.renderNow(true);
		expect(terminal.screen().join("\n")).toContain("proof.md");
	} finally {
		app.stop();
	}
});

it("scrolls earlier chat lines with the wheel and protects the main task after closing BTW", () => {
	const terminal = new VirtualTerminal(80, 24);
	let stopped = 0;
	const app = new MissionApp({ terminal, tickMs: 0, onInterrupt: () => stopped++ });
	app.start();
	try {
		app.setBusy(true);
		for (let n = 0; n < 50; n++) app.note(`history row ${n}`);
		terminal.type("\x1b[<64;22;8M");
		expect(app.view.scroll).toBe(3);
		terminal.type("\x1b[<65;22;8M");
		expect(app.view.scroll).toBe(0);
		let signal: AbortSignal | undefined;
		app.openBtw("what changed?", async (_, abort) => {
			signal = abort;
			return "answer";
		});
		terminal.type("\x1b");
		expect(signal?.aborted).toBe(false);
		terminal.type("\x1b");
		expect(signal?.aborted).toBe(true);
		terminal.type("\x1b");
		expect(stopped).toBe(0);
	} finally {
		app.stop();
	}
});
