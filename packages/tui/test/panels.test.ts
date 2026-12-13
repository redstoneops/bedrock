import { createId } from "@bedrock/protocol";
import { describe, expect, it } from "vitest";
import { MissionApp, VirtualTerminal } from "../src/index.ts";

function setup(width = 48, height = 16) {
	const terminal = new VirtualTerminal(width, height);
	const app = new MissionApp({ terminal, tickMs: 0, layout: "chat" });
	app.start();
	const redraw = () => {
		app.tui.renderNow(true);
		return terminal.screen().join("\n");
	};
	const send = (command: string) => {
		for (const key of `${command}\r`) terminal.type(key);
		return redraw();
	};
	return { app, terminal, redraw, send };
}

describe("panel navigation", () => {
	it.for([true, false])("reaches every row with side chat open, busy=%s", async (busy, { onTestFinished }) => {
		const { app, terminal, redraw, send } = setup();
		onTestFinished(() => app.stop());
		app.setBusy(busy);
		send("/sidechat");
		const lines = Array.from({ length: 36 }, (_, index) => `entry-${index}.`);
		app.showPanel("Results", lines);
		const seen = new Set<string>();
		for (let i = 0; i < lines.length; i++) {
			const screen = redraw();
			for (const line of lines) if (screen.includes(line)) seen.add(line);
			if (screen.includes("entry-35.")) break;
			terminal.type("\x1b[6~");
		}
		expect([...seen]).toEqual(lines);
		terminal.type("\x1b[H");
		expect(redraw()).toContain("entry-0.");
		terminal.type("\x1b[F");
		expect(redraw()).toContain("entry-35.");
		terminal.type("\x1b");
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(redraw()).toContain("SIDE CHAT");
		expect(app.view.sideChat.focus).toBe("sidechat");
	});

	it("clamps the panel offset after a taller resize", ({ onTestFinished }) => {
		const { app, terminal, redraw } = setup();
		onTestFinished(() => app.stop());
		app.showPanel(
			"Reports",
			Array.from({ length: 30 }, (_, index) => `entry-${index}.`),
		);
		redraw();
		terminal.type("\x1b[F");
		expect(redraw()).toContain("entry-29.");
		terminal.resize(48, 22);
		expect(redraw()).toContain("entry-29.");
		terminal.type("\x1b[A");
		expect(redraw()).not.toContain("entry-29.");
	});
});

describe("panel width", () => {
	it("uses wrapped rows for paging and reflows both ways", ({ onTestFinished }) => {
		const { app, terminal, redraw } = setup(32, 14);
		onTestFinished(() => app.stop());
		const records = Array.from(
			{ length: 9 },
			(_, i) => `Item ${i}: an unusually long line that names a file アカウント-${i}.mjs`,
		);
		app.showPanel("Paths", records);
		const found = new Set<number>();
		for (let i = 0; i < 10; i++) {
			const screen = redraw();
			for (const match of screen.matchAll(/-(\d)\.mjs/g)) found.add(Number(match[1]));
			terminal.type("\x1b[6~");
		}
		expect([...found]).toEqual(records.map((_, i) => i));
		terminal.resize(100, 24);
		const wide = redraw();
		expect(wide).toContain("1–9/9");
		expect(wide).toContain("アカウント-8.mjs");
	});

	it("retains tool output after a terminal resize", ({ onTestFinished }) => {
		const { app, terminal, redraw, send } = setup(118, 24);
		onTestFinished(() => app.stop());
		app.apply({
			type: "tool_call",
			missionId: createId("mission"),
			at: "t",
			card: {
				toolCallId: "result",
				workerId: createId("worker"),
				name: "bash",
				args: { command: "RAW_ARGS" },
				label: "$ node check.cjs",
				status: "ok",
				startedAt: "t",
				exitCode: 0,
				preview: ["Armazenamento de medições em arquivos com várias colunas. Verifique a linha final. COMPLETE"],
			},
		});
		expect(send("/tools bash")).toContain("COMPLETE");
		terminal.resize(46, 20);
		const compact = redraw();
		expect(compact).toContain("COMPLETE");
		expect(compact).not.toContain("RAW_ARGS");
		terminal.resize(118, 24);
		expect(redraw()).toContain("1–2/2");
	});
});

describe("live panels", () => {
	it("updates a checklist without requiring another /tasks", ({ onTestFinished }) => {
		const { app, send, redraw } = setup(80, 20);
		onTestFinished(() => app.stop());
		app.view.todos = [{ text: "Review the sum", status: "in_progress" }];
		expect(send("/tasks")).toContain("TASKS CHECKLIST (0/1)");
		app.apply({
			type: "tool_call",
			missionId: createId("mission"),
			at: "t",
			card: {
				toolCallId: "checklist",
				workerId: createId("worker"),
				name: "todo",
				args: { items: [{ text: "Review the sum", status: "completed" }] },
				label: "todo",
				status: "ok",
				startedAt: "t",
			},
		});
		const screen = redraw();
		expect(screen).toContain("TASKS CHECKLIST (1/1)");
		expect(screen).toContain("Review the sum [completed]");
	});

	it("reflects cost, state and check changes while inspecting the run", ({ onTestFinished }) => {
		const { app, send, redraw } = setup(80, 20);
		onTestFinished(() => app.stop());
		expect(send("/cost")).toContain("$0.0000");
		app.setCost(0.12, 1);
		expect(redraw()).toContain("$0.1200");
		expect(send("/status")).toContain("State: idle");
		app.setBusy(true);
		expect(redraw()).toContain("State: busy");
		expect(send("/checks")).toContain("No automated checks");
		app.view.gate = [
			{ name: "test", status: "passed", durationMs: 3, holdout: false },
			{ name: "nested-hidden-test", status: "failed", holdout: true },
		];
		const screen = redraw();
		expect(screen).toContain("[passed] test · 3 ms");
		expect(screen).toContain("[failed] holdout");
		expect(screen).not.toContain("nested-hidden-test");
	});
});

describe("Side Chat paging", () => {
	it.for([68, 108])(
		"reaches every paragraph at %i columns and scrolls only the focused pane",
		(width, { onTestFinished }) => {
			const { app, terminal, redraw, send } = setup(width, 20);
			onTestFinished(() => app.stop());
			for (let i = 0; i < 30; i++) app.view.note(`Main ${i}.`);
			send("/sidechat");
			const items = Array.from({ length: 20 }, (_, i) => `Part ${i}.`);
			app.view.sideChat.messages = [{ role: "assistant", text: items.join("\n\n") }];
			expect(redraw()).toContain("Part 19.");
			const seen = new Set<number>();
			for (let i = 0; i < 30; i++) {
				const page = redraw();
				for (const match of page.matchAll(/Part (\d+)\./g)) seen.add(Number(match[1]));
				if (page.includes("Part 0.")) break;
				terminal.type("\x1b[5~");
			}
			expect(app.view.scroll).toBe(0);
			expect(seen.size).toBe(20);
			expect(redraw()).toContain("End");
			terminal.type("\x0f");
			terminal.type("\x1b[5~");
			expect(redraw()).toContain("Part 0.");
			expect(app.view.scroll).toBeGreaterThan(0);
			const previous = app.view.scroll;
			terminal.type("\x0f");
			terminal.type("\x1b[F");
			expect(redraw()).toContain("Part 19.");
			expect(app.view.scroll).toBe(previous);
		},
	);
});

it("reports real Quick input and activity instead of mission placeholders", ({ onTestFinished }) => {
	const { app, send, redraw } = setup(60, 18);
	onTestFinished(() => app.stop());
	app.view.goal = "quick";
	const initial = send("/status");
	expect(initial).not.toMatch(/bootstrap|Goal: quick|Workers observed|Latest input/);
	send("Check UTC conversion");
	app.view.model = "script/scripted";
	const missionId = createId("mission");
	const workerId = createId("worker");
	const card = {
		name: "bash",
		status: "running" as const,
		workerId,
		toolCallId: "example",
		label: "Run checks",
		args: { internal: "hidden" },
		startedAt: "t",
	};
	app.apply({ type: "tool_call", missionId, at: "t", card });
	const work = send("/status");
	expect(work).toContain("State: busy · Running bash");
	expect(work).toContain("Model: script/scripted");
	expect(work).toContain("Latest input: Check UTC conversion");
	expect(work).not.toContain("hidden");
	app.apply({ type: "tool_call", missionId, at: "t", card: { ...card, status: "ok" } });
	app.apply({ type: "worker_activity", missionId, workerId, activity: "retrying", at: "t" });
	expect(redraw()).toContain("State: busy · Retrying");
	app.setBusy(false, "ready");
	const idle = redraw();
	expect(idle).toContain("State: idle");
	expect(idle).not.toContain("Retrying");
});
