import { createId, type GateResult } from "@bedrock/protocol";
import { describe, expect, it, vi } from "vitest";
import { MissionApp, VirtualTerminal } from "../src/index.ts";

const missionId = createId("mission");
const workerId = createId("worker");

function app(options: ConstructorParameters<typeof MissionApp>[0] = {}): {
	app: MissionApp;
	terminal: VirtualTerminal;
} {
	const terminal = new VirtualTerminal(100, 28);
	const instance = new MissionApp({ terminal, tickMs: 0, ...options });
	instance.start();
	return { app: instance, terminal };
}

function flush(instance: MissionApp): void {
	instance.tui.renderNow(true);
}

function typeLine(terminal: VirtualTerminal, text: string): void {
	for (const char of text) terminal.type(char);
	terminal.type("\r");
}

const passed: GateResult = {
	gateId: createId("gate"),
	gateVersion: 1,
	treeHash: "0123456789abcdef",
	startedAt: "t",
	finishedAt: "t",
	visible: [{ checkId: createId("check"), name: "test", status: "passed", durationMs: 1200, startedAt: "t" }],
	holdout: [{ checkId: createId("check"), name: "holdout-1", status: "passed", durationMs: 10, startedAt: "t" }],
	invariantViolations: [],
	integrity: { changedPaths: [], protectedTouched: [], unjustified: [], suspicious: [], clean: true },
	passed: true,
	passRatio: 1,
};

describe("MissionApp on a virtual terminal", () => {
	it("draws the cockpit and streams a mission to its proof of work", () => {
		const { app: instance, terminal } = app();
		flush(instance);
		expect(terminal.transcript()).toContain("describe a mission to start");
		instance.apply({ type: "mission_start", missionId, goal: "make the tests pass", workspace: "/w", at: "t" });
		instance.apply({ type: "mission_phase", missionId, phase: "execute", at: "t" });
		instance.apply({
			type: "worker_spawned",
			missionId,
			workerId,
			at: "t",
			spec: {
				missionId,
				strategyId: createId("strategy"),
				role: "worker",
				brief: "b",
				workspace: "/w",
				baseCommit: "c",
				turnCap: 10,
				kernel: false,
			},
		});
		instance.apply({ type: "assistant_delta", missionId, workerId, text: "", append: false, at: "t" });
		instance.apply({
			type: "assistant_delta",
			missionId,
			workerId,
			text: "Reading **the failing test** first.",
			append: true,
			at: "t",
		});
		instance.apply({
			type: "tool_call",
			missionId,
			at: "t",
			card: {
				toolCallId: "c1",
				workerId,
				name: "bash",
				args: {},
				label: "$ npm test",
				status: "running",
				startedAt: "t",
			},
		});
		flush(instance);
		instance.apply({
			type: "tool_call",
			missionId,
			at: "t",
			card: {
				toolCallId: "c1",
				workerId,
				name: "bash",
				args: {},
				label: "$ npm test",
				status: "ok",
				startedAt: "t",
				exitCode: 0,
				head: "exit 0 · 900ms\nall tests passed",
			},
		});
		instance.apply({ type: "verification", missionId, workerId, level: 2, result: passed, at: "t" });
		flush(instance);
		const live = terminal.transcript();
		expect(live).toContain("make the tests pass");
		expect(live).toContain("the failing test");
		expect(live).not.toContain("**the failing test**");
		expect(live).toContain("$ npm test");
		expect(live).toContain("GATE 2/2");
		// The running card was updated in place, not duplicated.
		expect(instance.view.conversation.filter((line) => line.kind === "tool")).toHaveLength(1);

		instance.apply({
			type: "mission_finish",
			missionId,
			finalState: "passed",
			at: "t",
			proof: {
				missionId,
				finalState: "passed",
				summary: "The gate passed on a tree whose hash is recorded.",
				diffStat: { files: 1, additions: 3, deletions: 1 },
				gate: passed,
				evidence: [],
				unverified: [],
				risks: [],
				checkpoints: [],
				cost: { usd: 0.42, tokens: 1200, wallClockMs: 61_000 },
				createdAt: "t",
			},
		});
		flush(instance);
		expect(terminal.transcript()).toContain("PROOF OF WORK — PASSED");
		expect(instance.view.busy).toBe(false);
		for (const line of terminal.screen()) expect(line.length).toBeLessThanOrEqual(100);
		instance.stop();
	});

	it("submits typed text, routes steering while busy and interrupts on Esc", () => {
		const submitted: string[] = [];
		let interrupts = 0;
		const { app: instance, terminal } = app({
			onSubmit: (text) => submitted.push(text),
			onInterrupt: () => interrupts++,
		});
		typeLine(terminal, "fix the parser");
		expect(submitted).toEqual(["fix the parser"]);
		instance.setBusy(true);
		typeLine(terminal, "try the lexer");
		expect(submitted).toEqual(["fix the parser", "try the lexer"]);
		expect(
			instance.view.conversation.some(
				(line) => line.kind === "user" && line.text.includes("(steering) try the lexer"),
			),
		).toBe(true);
		terminal.type("\u001b");
		// pi-tui waits briefly to tell a lone Esc from an escape sequence.
		return new Promise<void>((resolve) => {
			setTimeout(() => {
				expect(interrupts).toBe(1);
				instance.stop();
				resolve();
			}, 150);
		});
	});

	it("answers questions with the next submission and handles slash commands", async () => {
		const quits: number[] = [];
		const { app: instance, terminal } = app({ onQuit: () => quits.push(1) });
		const answer = instance.ask("Widen the sandbox?", ["yes", "no"]);
		flush(instance);
		expect(terminal.transcript()).toContain("Widen the sandbox? [yes / no]");
		typeLine(terminal, "yes");
		await expect(answer).resolves.toBe("yes");
		typeLine(terminal, "/help");
		expect(instance.view.panel?.lines.some((line) => line.startsWith("/agents"))).toBe(true);
		typeLine(terminal, "/agents");
		expect(instance.view.expanded).toBe("agents");
		typeLine(terminal, "/nope");
		expect(instance.view.conversation.at(-1)?.text).toContain("unknown command /nope");
		typeLine(terminal, "/quit");
		expect(quits).toHaveLength(1);
		instance.stop();
	});

	it("uses the chat layout for quick mode", () => {
		const { app: instance, terminal } = app({ layout: "chat" });
		flush(instance);
		const text = terminal.transcript();
		expect(text).toContain("quick");
		expect(text).not.toContain("APPROACHES");
		instance.stop();
	});

	it("keeps secret prompts out of the screen, history and submitted goals", async () => {
		const submitted: string[] = [];
		const { app: instance, terminal } = app({ onSubmit: (text) => submitted.push(text) });
		const secret = instance.askSecret("DeepSeek API key");
		terminal.type("\x1b[200~faux-private-key\x1b[201~");
		flush(instance);
		expect(terminal.transcript()).not.toContain("faux-private-key");
		terminal.type("\r");
		await expect(secret).resolves.toBe("faux-private-key");
		terminal.type("\x1b[A");
		expect(instance.editor.getText()).not.toContain("faux-private-key");
		expect(submitted).toEqual([]);
		const cancel = new AbortController();
		const next = instance.askSecret("OAuth callback", cancel.signal);
		cancel.abort();
		await expect(next).resolves.toBeUndefined();
		expect(instance.view.question).toBeUndefined();
		instance.stop();
	});

	it("opens the command picker and runs the selected slash command", async () => {
		const { app: instance, terminal } = app();
		terminal.type("\x10");
		for (const char of "cost") terminal.type(char);
		flush(instance);
		expect(terminal.transcript()).toContain("/cost");
		terminal.type("\r");
		await Promise.resolve();
		expect(instance.view.panel?.title).toBe("COST ESTIMATE");
		instance.stop();
	});

	it("supports keyboard navigation in a dropdown without passing input to the editor", async () => {
		const submitted: string[] = [];
		const { app: instance, terminal } = app({ onSubmit: (text) => submitted.push(text) });
		const selection = instance.choose("Pick a provider", [
			{ value: "anthropic", label: "Anthropic" },
			{ value: "openai", label: "OpenAI", description: "ChatGPT" },
		]);
		flush(instance);
		expect(terminal.transcript()).toContain("Pick a provider");
		terminal.type("\x1b[B");
		terminal.type("\r");
		await expect(selection).resolves.toBe("openai");
		typeLine(terminal, "fix the test");
		expect(submitted).toEqual(["fix the test"]);
		instance.stop();
	});

	it("asks permission with allow, deny and allow-all, and remembers allow-all", async () => {
		const { app: instance, terminal } = app();
		const first = instance.permit("$ rm -rf build", "destructive command");
		await new Promise((resolve) => setTimeout(resolve, 0));
		flush(instance);
		const screen = terminal.transcript();
		expect(screen).toContain("Allow");
		expect(screen).toContain("Don't allow");
		expect(screen).toContain("Allow all");
		terminal.type("\x1b[B");
		terminal.type("\r");
		await expect(first).resolves.toBe(false);
		const second = instance.permit("network access", "git clone");
		await new Promise((resolve) => setTimeout(resolve, 0));
		flush(instance);
		terminal.type("\x1b[B");
		terminal.type("\x1b[B");
		terminal.type("\r");
		await expect(second).resolves.toBe(true);
		expect(instance.allowAll).toBe(true);
		await expect(instance.permit("anything", "else")).resolves.toBe(true);
		instance.stop();
	});

	it("recalls prompts from earlier sessions with the up arrow and reports new ones", () => {
		const recorded: string[] = [];
		const { app: instance, terminal } = app({
			history: ["older goal", "yesterday's goal"],
			onHistory: (text) => recorded.push(text),
		});
		terminal.type("\x1b[A");
		expect(instance.editor.getText()).toBe("yesterday's goal");
		terminal.type("\x1b[A");
		expect(instance.editor.getText()).toBe("older goal");
		instance.editor.setText("");
		typeLine(terminal, "new goal");
		expect(recorded).toEqual(["new goal"]);
		instance.stop();
	});

	it("stays in the unified full-width UI and echoes the user message immediately on submit", () => {
		const submitted: string[] = [];
		const { app: instance, terminal } = app({ onSubmit: (text) => submitted.push(text) });
		instance.view.accessWarning = "warning: no sandbox";
		flush(instance);
		expect(terminal.transcript()).toContain("warning: no sandbox");
		typeLine(terminal, "fix the parser");
		flush(instance);
		expect(submitted).toEqual(["fix the parser"]);
		expect(instance.view.busy).toBe(true);
		expect(instance.view.conversation.filter((line) => line.kind === "user")).toHaveLength(1);
		// Even after strategy_tree and gate_compiled arrive, there is no vertical split sidebar separator.
		instance.apply({ type: "mission_start", missionId, goal: "fix the parser", workspace: "/w", at: "t" });
		instance.apply({
			type: "gate_compiled",
			missionId,
			gateId: createId("gate"),
			version: 1,
			checks: 1,
			checkList: [{ name: "test", command: "npm test", holdout: false }],
			at: "t",
		});
		flush(instance);
		expect(instance.view.conversation.filter((line) => line.kind === "user")).toHaveLength(1);
		expect(terminal.screen().some((row) => row.includes("│"))).toBe(false);
		expect(terminal.screen().join("\n")).toContain("GATE 0/1");
		instance.stop();
	});

	it("opens a parallel /sidechat split pane without affecting main task input, steering, or interrupts", async () => {
		const submitted: string[] = [];
		const sideQuestions: string[] = [];
		let interrupted = 0;
		const { app: instance, terminal } = app({
			onSubmit: (text) => submitted.push(text),
			onSideChat: (question) => sideQuestions.push(question),
			onInterrupt: () => {
				interrupted += 1;
			},
		});
		instance.apply({ type: "mission_start", missionId, goal: "solve PDE solver", workspace: "/w", at: "t" });
		flush(instance);
		expect(instance.view.busy).toBe(true);

		typeLine(terminal, "/sidechat what is worker 1 checking?");
		flush(instance);
		expect(instance.view.sideChat.open).toBe(true);
		expect(instance.view.sideChat.focus).toBe("sidechat");
		expect(sideQuestions).toEqual(["what is worker 1 checking?"]);
		expect(submitted).toEqual([]);
		expect(terminal.screen().some((row) => row.includes("│"))).toBe(true);

		// Follow-up plain message goes to parallel side chat, never steering the running mission.
		typeLine(terminal, "explain the boundary error");
		expect(sideQuestions).toEqual(["what is worker 1 checking?", "explain the boundary error"]);
		expect(submitted).toEqual([]);

		// Esc inside sidechat focuses main without aborting the running mission.
		terminal.type("\x1b");
		await new Promise((r) => setTimeout(r, 150));
		expect(interrupted).toBe(0);
		expect(instance.view.sideChat.open).toBe(true);
		expect(instance.view.sideChat.focus).toBe("main");

		// Ctrl+O focuses sidechat again; /sidechat close closes the split pane cleanly.
		terminal.type("\x0f");
		expect(instance.view.sideChat.focus).toBe("sidechat");
		typeLine(terminal, "/sidechat close");
		flush(instance);
		expect(instance.view.sideChat.open).toBe(false);
		expect(instance.view.sideChat.focus).toBe("main");
		expect(terminal.screen().some((row) => row.includes("│"))).toBe(false);
		instance.stop();
	});

	it("lets the user answer an ask prompt via offered options, direct custom text, or the custom editor fallback", async () => {
		const { app: instance, terminal } = app();
		// 1. Pick offered option with arrows + Enter.
		const p1 = instance.ask("Pick deploy target", ["staging", "production"]);
		flush(instance);
		expect(terminal.transcript()).toContain("staging");
		expect(terminal.transcript()).toContain("production");
		expect(terminal.transcript()).toContain("Custom answer");
		terminal.type("\x1b[B");
		terminal.type("\r");
		await expect(p1).resolves.toBe("production");

		// 2. Type custom answer directly into the option prompt and press Enter.
		const p2 = instance.ask("Start Redis and confirm", ["Started", "Skip"]);
		flush(instance);
		typeLine(terminal, "Started on custom port 6380");
		await expect(p2).resolves.toBe("Started on custom port 6380");

		// 3. Choose "Custom answer…" and write in the editor.
		const p3 = instance.ask("Confirm migration", ["Run", "Abort"]);
		flush(instance);
		terminal.type("\x1b[B");
		terminal.type("\x1b[B");
		terminal.type("\r");
		await Promise.resolve();
		flush(instance);
		expect(instance.view.question).toContain("custom reply");
		typeLine(terminal, "I ran alembic upgrade head");
		await expect(p3).resolves.toBe("I ran alembic upgrade head");
		expect(instance.view.question).toBeUndefined();
		instance.stop();
	});

	it("opens the /tasks panel with live todo checklist items", () => {
		const { app: instance, terminal } = app();
		instance.apply({
			type: "tool_call",
			missionId,
			at: "t",
			card: {
				toolCallId: "t1",
				workerId,
				name: "todo",
				args: {
					items: [
						{ text: "parse AST", status: "completed" },
						{ text: "check invariants", status: "in_progress" },
					],
				},
				label: "todo",
				status: "ok",
				startedAt: "t",
			},
		});
		typeLine(terminal, "/tasks");
		expect(instance.view.panel?.title).toBe("TASKS CHECKLIST (1/2)");
		expect(instance.view.panel?.lines.join("\n")).toContain("check invariants [in_progress]");
		instance.stop();
	});
});

describe("command discovery", () => {
	it("filters /help by topic and keeps mission-only suggestions out of quick mode", () => {
		const { app: instance, terminal } = app({ layout: "chat" });
		try {
			typeLine(terminal, "/help");
			expect(instance.view.panel?.lines).toContain("ACCOUNT");
			expect(instance.view.panel?.lines.some((line) => line.startsWith("/goal"))).toBe(false);
			typeLine(terminal, "/help provider");
			const help = instance.view.panel?.lines.join("\n");
			expect(help).toContain("/login");
			expect(help).toContain("/providers");
			expect(help).not.toContain("/tasks");
			typeLine(terminal, "/help no-match-here");
			expect(instance.view.panel?.lines.join("\n")).toContain("No commands");
		} finally {
			instance.stop();
		}
	});

	it("keeps a draft when selecting a command that needs a question", async () => {
		const sent: string[] = [];
		const { app: instance, terminal } = app({ onSubmit: (text) => sent.push(text) });
		try {
			instance.editor.setText("what changed?");
			terminal.type("\x10");
			typeLine(terminal, "btw");
			await Promise.resolve();
			expect(instance.editor.getText()).toBe("/btw what changed?");
			expect(sent).toEqual([]);
		} finally {
			instance.stop();
		}
	});

	it("searches multiple words, clears a filter, and prioritizes exact IDs", async () => {
		const { app: instance, terminal } = app();
		try {
			const selected = instance.choose("Models", [
				{ value: "demo/large", label: "Demo Large", description: "Tool support" },
				{ value: "demo", label: "Demo", description: "Tool support" },
			]);
			for (const c of "support large") terminal.type(c);
			flush(instance);
			expect(terminal.transcript()).toContain("1 match");
			terminal.type("\x15");
			typeLine(terminal, "demo");
			await expect(selected).resolves.toBe("demo");
		} finally {
			instance.stop();
		}
	});

	it("does not persist inline login arguments in either history", () => {
		const history: string[] = [];
		const { app: instance, terminal } = app({ onHistory: (line) => history.push(line) });
		try {
			typeLine(terminal, "/login provider placeholder");
			expect(history).toEqual([]);
			terminal.type("\x1b[A");
			expect(instance.editor.getText()).toBe("");
		} finally {
			instance.stop();
		}
	});

	it("dismisses completion before interrupting the mission", async () => {
		let interrupts = 0;
		const { app: instance, terminal } = app({ onInterrupt: () => interrupts++ });
		try {
			instance.setBusy(true);
			terminal.type("/");
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(instance.editor.isShowingAutocomplete()).toBe(true);
			terminal.type("\x1b");
			await new Promise((resolve) => setTimeout(resolve, 150));
			expect(instance.editor.isShowingAutocomplete()).toBe(false);
			expect(interrupts).toBe(0);
		} finally {
			instance.stop();
		}
	});
});

describe("interrupt confirmation", () => {
	it.each(["mission", "chat"] as const)(
		"clears after two Ctrl+C presses and exits after four even while busy in %s",
		(layout) => {
			const onInterrupt = vi.fn();
			const onQuit = vi.fn();
			const { app: instance, terminal } = app({ layout, onInterrupt, onQuit });
			vi.useFakeTimers();
			try {
				instance.setBusy(true);
				terminal.type("\x03");
				flush(instance);
				expect(terminal.screen().join("\n")).toContain("Press Ctrl+C again to clear text");
				vi.advanceTimersByTime(1501);
				expect(instance.view.interruptHint).toBeUndefined();
				terminal.type("\x03");
				terminal.type("x");
				terminal.type("\x03");
				terminal.type("\x1b[99;5:2u");
				terminal.type("\x1b[99;5:3u");
				expect(instance.editor.getText()).toBe("x");
				terminal.type("\x03");
				expect(instance.editor.getText()).toBe("");
				expect(instance.view.interruptHint).toContain("×2 to quit");
				expect(instance.view.interrupted).toBe(false);
				terminal.type("\x03");
				expect(onQuit).not.toHaveBeenCalled();
				expect(instance.view.interruptHint).toContain("again to quit");
				terminal.type("\x03");
				expect(onQuit).toHaveBeenCalledTimes(1);
				expect(onInterrupt).not.toHaveBeenCalled();
				expect(instance.view.interruptHint).toBeUndefined();
			} finally {
				instance.stop();
				vi.useRealTimers();
			}
		},
	);

	it.each(["mission", "chat"] as const)(
		"requires four consecutive presses even on an empty idle %s prompt",
		(layout) => {
			const onQuit = vi.fn();
			const { app: instance, terminal } = app({ layout, onQuit });
			vi.useFakeTimers();
			try {
				for (let i = 0; i < 3; i++) terminal.type("\x03");
				vi.advanceTimersByTime(1501);
				for (let i = 0; i < 3; i++) terminal.type("\x03");
				expect(onQuit).not.toHaveBeenCalled();
				terminal.type("\x03");
				expect(onQuit).toHaveBeenCalledTimes(1);
			} finally {
				instance.stop();
				vi.useRealTimers();
			}
		},
	);

	it.each(["\x0b", "\x1b[107;9u"])("clears only the focused draft with %j", async (key) => {
		const { app: instance, terminal } = app();
		const ask = vi.fn(async (question: string) => question);
		try {
			instance.editor.setText("main\nkeep");
			terminal.type("\x0f");
			instance.editor.setText("side\ndraft");
			terminal.type(key);
			expect(instance.editor.getText()).toBe("");
			expect(instance.view.expanded).toBe("none");
			terminal.type("\x0f");
			expect(instance.editor.getText()).toBe("main\nkeep");
			const secret = instance.askSecret("login");
			terminal.type("abc");
			terminal.type(key);
			terminal.type("new");
			terminal.type("\r");
			expect(await secret).toBe("new");
			const choice = instance.choose("pick", [
				{ label: "alpha", value: "a" },
				{ label: "beta", value: "b" },
			]);
			terminal.type("beta");
			terminal.type(key);
			terminal.type("\r");
			expect(await choice).toBe("a");
			instance.openBtw("", ask);
			terminal.type("discard");
			terminal.type(key);
			terminal.type("keep");
			terminal.type("\r");
			expect(ask.mock.calls[0]?.[0]).toBe("keep");
			terminal.type("\x03");
			terminal.type("\x03");
			expect(instance.editor.getText()).toBe("main\nkeep");
			terminal.type(key);
			expect(instance.editor.getText()).toBe("");
			typeLine(terminal, "/agents");
			expect(instance.view.expanded).toBe("agents");
		} finally {
			instance.stop();
		}
	});

	it("leaves a hidden answer and a permission popup untouched on the first press", async () => {
		const { app: instance, terminal } = app();
		try {
			const secret = instance.askSecret("test input");
			terminal.type("x");
			terminal.type("\x03");
			terminal.type("\r");
			expect(await secret).toBe("x");
			const permission = instance.permit("tool", "detail");
			await Promise.resolve();
			terminal.type("\x03");
			expect(instance.view.pickerOpen).toBe(true);
			terminal.type("\x03");
			expect(await permission).toBe(false);
		} finally {
			instance.stop();
		}
	});
});

it("shows advisor asides, keyboard help and recorded checks without running any commands", () => {
	const { app: instance, terminal } = app();
	try {
		instance.apply({
			type: "advisor_note",
			missionId,
			at: "t",
			note: { id: createId("entry"), workerId, tag: "aside", text: "One check passed", createdAt: "t" },
		});
		flush(instance);
		expect(terminal.screen().join("\n")).toContain("aside: One check passed");
		typeLine(terminal, "/shortcuts");
		expect(instance.view.panel?.lines.join("\n")).toContain("Ctrl+C");
		instance.view.gate = [{ name: "offline", status: "passed", durationMs: 3, holdout: false }];
		typeLine(terminal, "/checks");
		expect(instance.view.panel?.lines).toContain("[passed] offline · 3 ms");
	} finally {
		instance.stop();
	}
});

it("keeps the first Ctrl+C hint visible inside a compact picker", () => {
	const terminal = new VirtualTerminal(65, 16);
	const instance = new MissionApp({ terminal, tickMs: 0 });
	instance.start();
	try {
		terminal.type("\x10");
		terminal.type("\x03");
		flush(instance);
		expect(terminal.screen().join("\n")).toContain("Press Ctrl+C again to cancel");
		terminal.type("\x03");
		expect(instance.view.pickerOpen).toBe(false);
	} finally {
		instance.stop();
	}
});
